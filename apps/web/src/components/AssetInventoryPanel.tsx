import { useEffect, useMemo, useState } from "react";
import { ArrowUpDown, Check, Copy, ExternalLink, Eye, ShieldAlert } from "lucide-react";
import type {
  AssetCategory,
  AssetDownloadStatus,
  CrawledPage,
  CrawlAssetSortField,
  CrawlAssetSummary,
  CrawlRun,
  SortDirection
} from "@extractor/shared";
import { getCrawlAssetContentUrl, getCrawlAssets } from "../api";
import { Modal } from "./Modal";

const issueStatuses = ["failed", "blocked", "skipped"] as const;

async function getAllAssetsWithStatus(
  runId: string,
  status: (typeof issueStatuses)[number]
): Promise<CrawlAssetSummary[]> {
  const assets: CrawlAssetSummary[] = [];
  let offset = 0;
  let total = 0;
  do {
    const result = await getCrawlAssets(runId, {
      status,
      sortBy: "discoveredAt",
      sortDir: "asc",
      limit: 250,
      offset
    });
    assets.push(...result.assets);
    total = result.pagination.total;
    if (result.assets.length === 0 && offset < total) {
      throw new Error(`Could not load the complete ${status} asset list`);
    }
    offset += result.assets.length;
  } while (offset < total);
  return assets;
}

export function formatAssetBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let size = value;
  let unitIndex = -1;
  do {
    size /= 1024;
    unitIndex++;
  } while (size >= 1024 && unitIndex < units.length - 1);
  return `${size.toFixed(size < 10 ? 1 : 0)} ${units[unitIndex]}`;
}

export function getSafeDisplayPath(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    return parsed.pathname || "/";
  } catch {
    return null;
  }
}

export function getPreviewKind(asset: CrawlAssetSummary): "image" | "audio" | "video" | null {
  if (asset.downloadStatus !== "downloaded") return null;
  const mime = (asset.mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (
    mime === "image/png" ||
    mime === "image/jpeg" ||
    mime === "image/gif" ||
    mime === "image/webp" ||
    mime === "image/avif" ||
    mime === "image/x-icon" ||
    mime === "image/vnd.microsoft.icon" ||
    mime === "image/svg+xml"
  ) {
    return "image";
  }
  if (
    mime === "audio/mpeg" ||
    mime === "audio/mp4" ||
    mime === "audio/ogg" ||
    mime === "audio/wav" ||
    mime === "audio/webm"
  ) {
    return "audio";
  }
  if (mime === "video/mp4" || mime === "video/webm" || mime === "video/ogg") {
    return "video";
  }
  return null;
}

interface AssetInventoryPanelProps {
  runId: string;
  runStatus: CrawlRun["status"];
  pages: CrawledPage[];
}

export function AssetInventoryPanel({ runId, runStatus, pages }: AssetInventoryPanelProps) {
  const pageSize = 25;
  const [category, setCategory] = useState<AssetCategory | "all">("all");
  const [status, setStatus] = useState<AssetDownloadStatus | "all">("all");
  const [mimeFilter, setMimeFilter] = useState("");
  const [sourcePageFilter, setSourcePageFilter] = useState("all");
  const [sortBy, setSortBy] = useState<CrawlAssetSortField>("discoveredAt");
  const [sortDir, setSortDir] = useState<SortDirection>("asc");
  const [page, setPage] = useState(0);
  const [result, setResult] = useState<Awaited<ReturnType<typeof getCrawlAssets>> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [selectedAsset, setSelectedAsset] = useState<CrawlAssetSummary | null>(null);
  const [previewError, setPreviewError] = useState(false);
  const [copyingIssues, setCopyingIssues] = useState(false);
  const [issueList, setIssueList] = useState("");
  const [issueListError, setIssueListError] = useState("");
  const [issuesCopied, setIssuesCopied] = useState(false);

  useEffect(() => {
    setSelectedAsset(null);
    setPage(0);
    setIssueList("");
    setIssueListError("");
    setIssuesCopied(false);
  }, [runId]);

  useEffect(() => {
    setPreviewError(false);
  }, [selectedAsset?.id]);

  useEffect(() => {
    let active = true;
    let loadedOnce = false;
    const load = async () => {
      if (!loadedOnce) {
        setLoading(true);
      }
      try {
        const inventory = await getCrawlAssets(runId, {
          limit: pageSize,
          offset: page * pageSize,
          sortBy,
          sortDir,
          ...(category === "all" ? {} : { category }),
          ...(status === "all" ? {} : { status }),
          ...(mimeFilter.trim() ? { mime: mimeFilter.trim() } : {}),
          ...(sourcePageFilter === "all" ? {} : { sourcePage: sourcePageFilter })
        });
        if (active) {
          setResult(inventory);
          setError("");
        }
      } catch (requestError) {
        if (active) setError(requestError instanceof Error ? requestError.message : "Could not load asset inventory");
      } finally {
        if (active) {
          loadedOnce = true;
          setLoading(false);
        }
      }
    };
    void load();
    const timer = runStatus === "pending" || runStatus === "running"
      ? window.setInterval(() => { void load(); }, 2000)
      : null;
    return () => {
      active = false;
      if (timer !== null) window.clearInterval(timer);
    };
  }, [runId, runStatus, category, status, mimeFilter, sourcePageFilter, sortBy, sortDir, page, reloadKey]);

  const report = result?.report;
  const totalPages = Math.max(1, Math.ceil((result?.pagination.total ?? 0) / pageSize));
  const failedPages = pages.filter((item) => item.crawlError);
  const issueCount = report
    ? report.failedAssets + report.blockedAssets + report.skippedAssets + failedPages.length
    : failedPages.length;
  const runActive = runStatus === "pending" || runStatus === "running";

  const pageLimits = useMemo(() => {
    return pages.filter(
      (item) =>
        item.discoveryLimitsReached.length > 0 ||
        item.inaccessibleStylesheets.length > 0 ||
        item.interactionDiscoveryRan
    );
  }, [pages]);

  function toggleSort(field: CrawlAssetSortField) {
    if (sortBy === field) {
      setSortDir((current) => (current === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(field);
      setSortDir("asc");
    }
    setPage(0);
  }

  async function copyIssueList() {
    setCopyingIssues(true);
    setIssueListError("");
    setIssuesCopied(false);
    try {
      const assetsByStatus = await Promise.all(
        issueStatuses.map(async (issueStatus) => ({
          status: issueStatus,
          assets: await getAllAssetsWithStatus(runId, issueStatus)
        }))
      );
      const lines = [
        `Scrawler crawl issue list`,
        `Run ID: ${runId}`,
        `Asset issues: ${assetsByStatus.reduce((total, group) => total + group.assets.length, 0)}`,
        `Failed pages: ${failedPages.length}`
      ];
      for (const group of assetsByStatus) {
        for (const asset of group.assets) {
          lines.push(
            "",
            `[${group.status.toUpperCase()}] ${asset.filename ?? asset.url}`,
            `URL: ${asset.url}`,
            `Reason: ${asset.errorMessage ?? "No error details recorded"}`,
            `HTTP status: ${asset.httpStatus ?? "—"}`,
            `Browser status: ${asset.browserStatus ?? "—"}`,
            `Browser error: ${asset.browserError ?? "—"}`,
            `Retries: ${asset.retryCount}`,
            `Source pages: ${asset.sourcePages.length > 0 ? asset.sourcePages.join(", ") : "Unavailable"}`
          );
        }
      }
      for (const page of failedPages) {
        lines.push(
          "",
          `[PAGE FAILED] ${page.title || "Untitled page"}`,
          `URL: ${page.url}`,
          `Reason: ${page.crawlError}`
        );
      }
      const content = lines.join("\n");
      setIssueList(content);
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard access is unavailable; select and copy the error list below.");
      }
      await navigator.clipboard.writeText(content);
      setIssuesCopied(true);
    } catch (requestError) {
      setIssueListError(requestError instanceof Error ? requestError.message : "Could not copy the error list");
    } finally {
      setCopyingIssues(false);
    }
  }

  const previewKind = selectedAsset ? getPreviewKind(selectedAsset) : null;
  const safePath = selectedAsset ? getSafeDisplayPath(selectedAsset.finalUrl ?? selectedAsset.url) : null;

  return (
    <div className="stack-lg">
      <section className="panel asset-inventory" aria-labelledby="asset-inventory-title" aria-busy={loading}>
        <div className="panel-heading asset-inventory-heading">
          <div>
            <h2 id="asset-inventory-title">Asset inventory</h2>
            <small>
              {report
                ? `${report.discoveredAssets.toLocaleString()} discovered across ${pages.length.toLocaleString()} crawled page${pages.length === 1 ? "" : "s"}`
                : "Discovered resources for the selected crawl run"}
            </small>
          </div>
          <div className="asset-filters">
            <label>
              <span className="visually-hidden">Filter by category</span>
              <select
                value={category}
                onChange={(event) => {
                  setCategory(event.target.value as AssetCategory | "all");
                  setPage(0);
                }}
              >
                <option value="all">All categories</option>
                <option value="image">Images</option>
                <option value="font">Fonts</option>
                <option value="stylesheet">Stylesheets</option>
                <option value="script">Scripts</option>
                <option value="media">Media</option>
                <option value="data">Data</option>
                <option value="model">3D models</option>
                <option value="document">Documents</option>
                <option value="other">Other</option>
                <option value="unknown">Unknown</option>
              </select>
            </label>
            <label>
              <span className="visually-hidden">Filter by download status</span>
              <select
                value={status}
                onChange={(event) => {
                  setStatus(event.target.value as AssetDownloadStatus | "all");
                  setPage(0);
                }}
              >
                <option value="all">All statuses</option>
                <option value="downloaded">Downloaded</option>
                <option value="failed">Failed</option>
                <option value="skipped">Skipped</option>
                <option value="blocked">Blocked</option>
                <option value="pending">Pending</option>
              </select>
            </label>
            <label>
              <span className="visually-hidden">Filter by MIME type</span>
              <input
                type="search"
                className="filter-input"
                placeholder="Filter MIME (e.g. image/png)"
                value={mimeFilter}
                onChange={(event) => {
                  setMimeFilter(event.target.value);
                  setPage(0);
                }}
              />
            </label>
            <label>
              <span className="visually-hidden">Filter by source page</span>
              <select
                value={sourcePageFilter}
                onChange={(event) => {
                  setSourcePageFilter(event.target.value);
                  setPage(0);
                }}
              >
                <option value="all">All source pages</option>
                {pages.map((item) => (
                  <option key={item.id} value={item.url}>
                    {item.title || item.url}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span className="visually-hidden">Sort assets</span>
              <select
                value={`${sortBy}:${sortDir}`}
                onChange={(event) => {
                  const [nextField, nextDir] = event.target.value.split(":") as [CrawlAssetSortField, SortDirection];
                  setSortBy(nextField);
                  setSortDir(nextDir);
                  setPage(0);
                }}
              >
                <option value="discoveredAt:asc">Order: Discovered (oldest)</option>
                <option value="discoveredAt:desc">Order: Discovered (newest)</option>
                <option value="filename:asc">Name (A–Z)</option>
                <option value="filename:desc">Name (Z–A)</option>
                <option value="sizeBytes:desc">Size (largest)</option>
                <option value="sizeBytes:asc">Size (smallest)</option>
                <option value="status:asc">Status (A–Z)</option>
                <option value="category:asc">Category (A–Z)</option>
                <option value="mimeType:asc">MIME (A–Z)</option>
              </select>
            </label>
          </div>
        </div>

        {error && <div className="notice error asset-error" role="alert">{error}</div>}

        {report && (
          <div className="asset-summary asset-summary-6">
            <article><span>Discovered</span><strong>{report.discoveredAssets.toLocaleString()}</strong></article>
            <article><span>Downloaded</span><strong className="asset-success">{report.downloadedAssets.toLocaleString()}</strong></article>
            <article><span>Failed</span><strong className={report.failedAssets > 0 ? "asset-danger" : ""}>{report.failedAssets.toLocaleString()}</strong></article>
            <article><span>Skipped</span><strong className={report.skippedAssets > 0 ? "asset-warning" : ""}>{report.skippedAssets.toLocaleString()}</strong></article>
            <article><span>Blocked</span><strong className={report.blockedAssets > 0 ? "asset-danger" : ""}>{report.blockedAssets.toLocaleString()}</strong></article>
            <article><span>Downloaded size</span><strong>{formatAssetBytes(report.totalDownloadedBytes)}</strong></article>
          </div>
        )}

        {report && (
          <div className="asset-issue-copy">
            <div className="asset-issue-copy-heading">
              <div>
                <strong>Copy error list</strong>
                <small>
                  {issueCount.toLocaleString()} issue{issueCount === 1 ? "" : "s"} across failed, blocked, skipped assets, and failed pages
                </small>
              </div>
              <button
                type="button"
                className="secondary-button"
                onClick={() => void copyIssueList()}
                disabled={copyingIssues || runActive || issueCount === 0}
                aria-busy={copyingIssues}
              >
                {issuesCopied ? <Check size={14} /> : <Copy size={14} />}
                <span>
                  {copyingIssues
                    ? "Collecting…"
                    : issuesCopied
                      ? "Copied"
                      : runActive
                        ? "Wait for crawl"
                        : issueCount === 0
                          ? "No errors to copy"
                          : "Copy all issues"}
                </span>
              </button>
            </div>
            {runActive && issueCount > 0 && (
              <small className="muted-note">Wait for the crawl to finish so the copied list includes its final results.</small>
            )}
            {issueListError && <div className="notice error asset-error" role="alert">{issueListError}</div>}
            {issueList && <pre className="asset-issue-list" aria-label="Combined crawl error list">{issueList}</pre>}
          </div>
        )}

        {loading && !result ? (
          <div className="skeleton-list" role="status" aria-label="Loading asset inventory" aria-busy="true">
            <div className="skeleton-row" />
            <div className="skeleton-row" />
            <div className="skeleton-row" />
            <div className="skeleton-row" />
          </div>
        ) : error && !result ? (
          <div className="empty-row" role="alert">
            <span>Asset inventory could not be loaded.</span>
            <button type="button" className="text-button" onClick={() => setReloadKey((value) => value + 1)}>
              Retry
            </button>
          </div>
        ) : result && result.assets.length > 0 ? (
          <div className="table-scroll">
            <table className="data-table asset-table">
              <thead>
                <tr>
                  <th>
                    <button type="button" className="sort-button" onClick={() => toggleSort("filename")}>
                      Filename <ArrowUpDown size={12} />
                    </button>
                  </th>
                  <th>
                    <button type="button" className="sort-button" onClick={() => toggleSort("category")}>
                      Category <ArrowUpDown size={12} />
                    </button>
                  </th>
                  <th>
                    <button type="button" className="sort-button" onClick={() => toggleSort("mimeType")}>
                      MIME <ArrowUpDown size={12} />
                    </button>
                  </th>
                  <th>
                    <button type="button" className="sort-button" onClick={() => toggleSort("sizeBytes")}>
                      Size <ArrowUpDown size={12} />
                    </button>
                  </th>
                  <th>Dimensions</th>
                  <th>
                    <button type="button" className="sort-button" onClick={() => toggleSort("status")}>
                      Status <ArrowUpDown size={12} />
                    </button>
                  </th>
                  <th>Source page</th>
                  <th>Method</th>
                  <th><span className="visually-hidden">Inspect</span></th>
                </tr>
              </thead>
              <tbody>
                {result.assets.map((asset) => {
                  const dimensions = asset.width && asset.height ? `${asset.width}×${asset.height}` : "—";
                  const primarySource = asset.sourcePages[0] ?? "—";
                  const methods = asset.discoveryMethods.length > 0 ? asset.discoveryMethods.join(", ") : "—";
                  return (
                    <tr
                      key={asset.id}
                      tabIndex={0}
                      className={selectedAsset?.id === asset.id ? "selected-row" : ""}
                      onClick={() => setSelectedAsset(asset)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          setSelectedAsset(asset);
                        }
                      }}
                    >
                      <td className="cell-primary">
                        <strong title={asset.filename ?? asset.url}>{asset.filename ?? asset.url}</strong>
                        <small title={asset.url}>{asset.url}</small>
                      </td>
                      <td><span className="tag-badge">{asset.category}</span></td>
                      <td className="mono-cell">{asset.mimeType ?? "—"}</td>
                      <td className="mono-cell">{asset.sizeBytes !== null ? formatAssetBytes(asset.sizeBytes) : "—"}</td>
                      <td className="mono-cell">{dimensions}</td>
                      <td><span className={`asset-status ${asset.downloadStatus}`}>{asset.downloadStatus}</span></td>
                      <td className="cell-truncate" title={asset.sourcePages.join(", ")}>
                        {primarySource}
                        {asset.sourcePages.length > 1 ? ` (+${asset.sourcePages.length - 1})` : ""}
                      </td>
                      <td className="cell-truncate" title={methods}>{methods}</td>
                      <td>
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`Inspect ${asset.filename ?? asset.url}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            setSelectedAsset(asset);
                          }}
                        >
                          <Eye size={14} />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="empty-row">
            {result && result.report.discoveredAssets > 0
              ? "No assets match the selected filters."
              : "No assets recorded for this crawl run."}
          </div>
        )}

        {result && result.pagination.total > 0 && (
          <div className="asset-pagination">
            <span>
              Showing {result.pagination.offset + 1}–{result.pagination.offset + result.assets.length} of {result.pagination.total.toLocaleString()}
            </span>
            <div>
              <button
                type="button"
                className="secondary-button"
                disabled={page === 0}
                onClick={() => setPage((value) => Math.max(0, value - 1))}
              >
                Previous
              </button>
              <span>Page {page + 1} of {totalPages}</span>
              <button
                type="button"
                className="secondary-button"
                disabled={page + 1 >= totalPages}
                onClick={() => setPage((value) => value + 1)}
              >
                Next
              </button>
            </div>
          </div>
        )}
      </section>

      <section className="panel" aria-labelledby="completeness-title">
        <div className="panel-heading">
          <h2 id="completeness-title">Completeness &amp; exploration limits</h2>
        </div>
        <div className="panel-body stack-md">
          <p className="muted-note">
            Asset discovery is bounded by page, depth, byte, timeout, and interaction budgets. Discovered counts reflect observed references, not a guarantee of 100% site completeness.
          </p>
          {report ? (
            <div className="kv-grid">
              <div><span>Pending assets</span><strong>{report.pendingAssets.toLocaleString()}</strong></div>
              <div><span>Unknown type assets</span><strong>{report.unknownTypeAssets.toLocaleString()}</strong></div>
              <div><span>Unavailable metadata</span><strong>{report.assetsWithUnavailableMetadata.toLocaleString()}</strong></div>
              <div><span>Duplicate content hashes</span><strong>{report.duplicateContentAssets.toLocaleString()}</strong></div>
              <div><span>Duplicate URL references</span><strong>{report.duplicateReferences.toLocaleString()}</strong></div>
            </div>
          ) : (
            <p className="muted-note">Completeness metrics are not yet available for this run.</p>
          )}
          {pageLimits.length > 0 ? (
            <div className="limit-list">
              {pageLimits.map((item) => (
                <article key={item.id} className="limit-item">
                  <strong>{item.title || item.url}</strong>
                  <small>
                    Interactions: {item.interactionDiscoveryRan ? `${item.interactionCount} executed` : "not run"}
                    {item.discoveryLimitsReached.length > 0 ? ` · Limits reached: ${item.discoveryLimitsReached.join(", ")}` : ""}
                    {item.inaccessibleStylesheets.length > 0 ? ` · Inaccessible CSS: ${item.inaccessibleStylesheets.length}` : ""}
                  </small>
                </article>
              ))}
            </div>
          ) : (
            <p className="muted-note">
              {pages.length > 0
                ? "No per-page discovery limits or inaccessible stylesheets were reported on recorded pages."
                : "No per-page exploration limit data is available yet."}
            </p>
          )}
        </div>
      </section>

      <Modal
        open={Boolean(selectedAsset)}
        title={selectedAsset?.filename ?? "Asset details"}
        onClose={() => setSelectedAsset(null)}
        variant="drawer"
      >
        {selectedAsset && (
          <div className="drawer-stack">
            <div className="drawer-preview-box">
              {previewKind === "image" && !previewError && (
                <img
                  src={getCrawlAssetContentUrl(runId, selectedAsset.id)}
                  alt={selectedAsset.filename ?? selectedAsset.url}
                  className="safe-asset-preview"
                  onError={() => setPreviewError(true)}
                />
              )}
              {previewKind === "audio" && !previewError && (
                <audio controls src={getCrawlAssetContentUrl(runId, selectedAsset.id)} className="safe-media-preview" />
              )}
              {previewKind === "video" && !previewError && (
                <video controls src={getCrawlAssetContentUrl(runId, selectedAsset.id)} className="safe-media-preview" />
              )}
              {(!previewKind || previewError) && (
                <div className="preview-unavailable">
                  <ShieldAlert size={18} />
                  <span>
                    {previewError
                      ? "Preview could not be loaded from stored artifacts."
                      : selectedAsset.downloadStatus !== "downloaded"
                        ? `Preview unavailable (status: ${selectedAsset.downloadStatus}).`
                        : "Preview is disabled for scripts, active HTML, and unsupported binary formats."}
                  </span>
                </div>
              )}
            </div>

            <dl className="detail-list">
              <div>
                <dt>Status</dt>
                <dd><span className={`asset-status ${selectedAsset.downloadStatus}`}>{selectedAsset.downloadStatus}</span></dd>
              </div>
              <div>
                <dt>URL</dt>
                <dd className="mono-wrap">
                  <a href={selectedAsset.url} target="_blank" rel="noreferrer">
                    {selectedAsset.url} <ExternalLink size={12} />
                  </a>
                </dd>
              </div>
              {selectedAsset.finalUrl && (
                <div>
                  <dt>Final URL</dt>
                  <dd className="mono-wrap">{selectedAsset.finalUrl}</dd>
                </div>
              )}
              {safePath && (
                <div>
                  <dt>Path</dt>
                  <dd className="mono-wrap">{safePath}</dd>
                </div>
              )}
              <div>
                <dt>Category / MIME</dt>
                <dd>{selectedAsset.category} · {selectedAsset.mimeType ?? "Unavailable"}</dd>
              </div>
              <div>
                <dt>Size</dt>
                <dd>{selectedAsset.sizeBytes !== null ? `${formatAssetBytes(selectedAsset.sizeBytes)} (${selectedAsset.sizeBytes.toLocaleString()} B)` : "Unavailable"}</dd>
              </div>
              {(selectedAsset.width !== null || selectedAsset.height !== null) && (
                <div>
                  <dt>Dimensions</dt>
                  <dd>{selectedAsset.width ?? "?"} × {selectedAsset.height ?? "?"} px</dd>
                </div>
              )}
              {selectedAsset.sha256 && (
                <div>
                  <dt>SHA-256</dt>
                  <dd className="mono-wrap">{selectedAsset.sha256}</dd>
                </div>
              )}
              <div>
                <dt>Source pages ({selectedAsset.sourcePages.length})</dt>
                <dd>
                  {selectedAsset.sourcePages.length > 0 ? (
                    <ul className="plain-list">
                      {selectedAsset.sourcePages.map((src) => <li key={src} className="mono-wrap">{src}</li>)}
                    </ul>
                  ) : "Unavailable"}
                </dd>
              </div>
              <div>
                <dt>Discovery methods</dt>
                <dd>{selectedAsset.discoveryMethods.length > 0 ? selectedAsset.discoveryMethods.join(", ") : "Unavailable"}</dd>
              </div>
              {(selectedAsset.requestMethod || selectedAsset.resourceType || selectedAsset.initiatorType ||
                selectedAsset.httpStatus !== null || selectedAsset.browserStatus !== null || selectedAsset.retryCount > 0) && (
                <div>
                  <dt>Request diagnostics</dt>
                  <dd>
                    {[selectedAsset.requestMethod, selectedAsset.resourceType, selectedAsset.initiatorType]
                      .filter(Boolean).join(" · ") || "Request metadata unavailable"}
                    {" · "}HTTP {selectedAsset.httpStatus ?? "—"}
                    {" · "}Browser {selectedAsset.browserStatus ?? "—"}
                    {" · "}Retries {selectedAsset.retryCount}
                  </dd>
                </div>
              )}
              {selectedAsset.browserMimeType && (
                <div>
                  <dt>Browser MIME</dt>
                  <dd>{selectedAsset.browserMimeType}</dd>
                </div>
              )}
              {selectedAsset.captureSource && (
                <div>
                  <dt>Capture source</dt>
                  <dd>{selectedAsset.captureSource === "browser" ? "Browser response" : selectedAsset.captureSource === "direct" ? "Independent download" : "Existing stored asset"}</dd>
                </div>
              )}
              {selectedAsset.browserError && (
                <div>
                  <dt>Browser request error</dt>
                  <dd className="asset-error-text">{selectedAsset.browserError}</dd>
                </div>
              )}
              {selectedAsset.sourceStylesheets.length > 0 && (
                <div>
                  <dt>Source stylesheets</dt>
                  <dd>
                    <ul className="plain-list">
                      {selectedAsset.sourceStylesheets.map((url) => <li key={url} className="mono-wrap">{url}</li>)}
                    </ul>
                  </dd>
                </div>
              )}
              {selectedAsset.originalReferences.length > 0 && (
                <div>
                  <dt>Original references</dt>
                  <dd>
                    <ul className="plain-list">
                      {selectedAsset.originalReferences.map((reference) => <li key={reference} className="mono-wrap">{reference}</li>)}
                    </ul>
                  </dd>
                </div>
              )}
              {selectedAsset.errorMessage && (
                <div>
                  <dt>Error</dt>
                  <dd className="asset-error-text">{selectedAsset.errorMessage}</dd>
                </div>
              )}
            </dl>
          </div>
        )}
      </Modal>
    </div>
  );
}
