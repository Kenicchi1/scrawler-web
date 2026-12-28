import { useEffect, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ChevronDown, ChevronRight, Download, Globe2, Play, Square, Trash2, Wrench } from "lucide-react";
import { crawlArchiveFilename } from "@extractor/shared";
import type {
  AnalysisReport,
  CrawledPage,
  CrawlWaitMode,
  CrawlRun,
  Project,
  ReconstructionRun,
  StudioFile
} from "@extractor/shared";
import {
  cancelCrawl,
  deleteProject,
  fetchCrawlArchive,
  generateAnalysis,
  getAnalysis,
  getCrawlRun,
  getCrawlRuns,
  getProject,
  getReconstructions,
  getStudioFiles,
  startCrawl,
  startReconstruction
} from "../api";
import { AssetInventoryPanel, formatAssetBytes } from "../components/AssetInventoryPanel";
import { Skeleton } from "../components/Skeleton";
import { StudioWorkspace } from "../components/StudioWorkspace";
import { StructureExplorer } from "../components/StructureExplorer";
import { Modal } from "../components/Modal";
import { useToast } from "../components/Toast";

type ProjectTab = "overview" | "crawl" | "assets" | "structure" | "analysis" | "reconstruction" | "studio";

const PROJECT_TABS: Array<{ id: ProjectTab; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "crawl", label: "Crawl" },
  { id: "assets", label: "Assets" },
  { id: "structure", label: "Structure" },
  { id: "analysis", label: "Analysis" },
  { id: "reconstruction", label: "Reconstruction" },
  { id: "studio", label: "Studio" }
];

type SaveFilePickerWindow = Window & {
  showSaveFilePicker?: (options: { suggestedName: string }) => Promise<{
    createWritable: () => Promise<WritableStream<Uint8Array>>;
  }>;
};

function isSafeCssColor(value: string): boolean {
  const trimmed = value.trim();
  return /^(#[0-9a-fA-F]{3,8}|rgba?\([^)]+\)|hsla?\([^)]+\)|[a-zA-Z]{3,20})$/.test(trimmed);
}

interface ProjectDetailPageProps {
  onProjectLoaded: (name: string | null) => void;
}

export function ProjectDetailPage({ onProjectLoaded }: ProjectDetailPageProps) {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const { pushToast } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get("tab") as ProjectTab | null;
  const activeTab: ProjectTab = PROJECT_TABS.some((t) => t.id === tabParam) ? (tabParam as ProjectTab) : "overview";

  const [project, setProject] = useState<Project | null>(null);
  const [runs, setRuns] = useState<CrawlRun[]>([]);
  const [selected, setSelected] = useState<{ run: CrawlRun; pages: CrawledPage[] } | null>(null);
  const [analysis, setAnalysis] = useState<AnalysisReport | null>(null);
  const [reconstructions, setReconstructions] = useState<ReconstructionRun[]>([]);
  const [activeReconstructionId, setActiveReconstructionId] = useState<string | null>(null);
  const [reconstructionFiles, setReconstructionFiles] = useState<Record<string, StudioFile[]>>({});

  const [maxPages, setMaxPages] = useState(10);
  const [maxDepth, setMaxDepth] = useState(1);
  const [waitMode, setWaitMode] = useState<CrawlWaitMode>("balanced");
  const [readySelector, setReadySelector] = useState("");
  const [loadingSelector, setLoadingSelector] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [downloadingArchive, setDownloadingArchive] = useState(false);
  const [expandedPages, setExpandedPages] = useState<Record<string, boolean>>({});
  const [evidenceFilter, setEvidenceFilter] = useState<"all" | "observed" | "inferred">("all");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deletingProject, setDeletingProject] = useState(false);

  function setTab(tab: ProjectTab) {
    setSearchParams({ tab });
  }

  async function refresh(keepSelectedRunId?: string) {
    if (!id) return;
    setLoading(true);
    setError("");
    try {
      const [loadedProject, loadedRuns] = await Promise.all([getProject(id), getCrawlRuns(id)]);
      setProject(loadedProject);
      onProjectLoaded(loadedProject.name);
      setRuns(loadedRuns);
      const targetRunId = keepSelectedRunId ?? selected?.run.id ?? loadedRuns[0]?.id;
      if (targetRunId && loadedRuns.some((r) => r.id === targetRunId)) {
        const [runDetail, loadedAnalysis, loadedReconstructions] = await Promise.all([
          getCrawlRun(targetRunId),
          getAnalysis(targetRunId),
          getReconstructions(targetRunId)
        ]);
        setSelected(runDetail);
        setAnalysis(loadedAnalysis);
        setReconstructions(loadedReconstructions);
        const completed = loadedReconstructions.find((r) => r.status === "completed");
        if (completed && (!activeReconstructionId || !loadedReconstructions.some((r) => r.id === activeReconstructionId))) {
          setActiveReconstructionId(completed.id);
        }
      } else {
        setSelected(null);
        setAnalysis(null);
        setReconstructions([]);
      }
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not load project");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
    return () => onProjectLoaded(null);
  }, [id]);

  useEffect(() => {
    const shouldPoll = runs.some((run) => run.status === "pending" || run.status === "running")
      || reconstructions.some((run) => run.status === "pending" || run.status === "building");
    if (!shouldPoll) return;
    const timer = window.setInterval(() => {
      void refresh(selected?.run.id);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [runs, reconstructions, selected?.run.id]);

  async function selectRun(runId: string) {
    setError("");
    try {
      const [runDetail, loadedAnalysis, loadedReconstructions] = await Promise.all([
        getCrawlRun(runId),
        getAnalysis(runId),
        getReconstructions(runId)
      ]);
      setSelected(runDetail);
      setAnalysis(loadedAnalysis);
      setReconstructions(loadedReconstructions);
      const completed = loadedReconstructions.find((r) => r.status === "completed");
      setActiveReconstructionId(completed?.id ?? null);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not load run");
    }
  }

  async function handleStartCrawl() {
    if (!id) return;
    setError("");
    try {
      const newRun = await startCrawl(id, maxPages, maxDepth, {
        waitMode,
        ...(readySelector.trim() ? { readySelector: readySelector.trim() } : {}),
        ...(loadingSelector.trim() ? { loadingSelector: loadingSelector.trim() } : {})
      });
      pushToast("Crawl started.", "success");
      await refresh(newRun.id);
      setTab("crawl");
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not start crawl");
    }
  }

  async function handleCancelCrawl() {
    if (!selected) return;
    setError("");
    try {
      await cancelCrawl(selected.run.id);
      pushToast("Crawl cancellation requested.", "info");
      await refresh(selected.run.id);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not cancel crawl");
    }
  }

  async function handleDeleteProject() {
    if (!id || !project || deletingProject) return;
    setDeletingProject(true);
    setError("");
    try {
      const result = await deleteProject(id);
      setConfirmDelete(false);
      if (result.cleanupWarnings.length > 0) {
        pushToast(`Project deleted. ${result.cleanupWarnings.join(" ")}`, "info");
      } else {
        pushToast(`Deleted "${project.name}"`, "success");
      }
      onProjectLoaded(null);
      navigate("/projects", { replace: true });
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not delete project");
    } finally {
      setDeletingProject(false);
    }
  }

  async function handleDownloadArchive() {
    if (!selected || !project) return;
    const runId = selected.run.id;
    setError("");
    setDownloadingArchive(true);
    try {
      const filename = crawlArchiveFilename(project.targetUrl);
      const pickerWindow = window as SaveFilePickerWindow;
      if (pickerWindow.showSaveFilePicker) {
        const fileHandle = await pickerWindow.showSaveFilePicker({ suggestedName: filename });
        const response = await fetchCrawlArchive(runId);
        if (!response.body) throw new Error("The archive response did not contain a file stream");
        await response.body.pipeTo(await fileHandle.createWritable());
        return;
      }
      const response = await fetchCrawlArchive(runId);
      const objectUrl = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = filename;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    } catch (requestError) {
      if (requestError instanceof DOMException && requestError.name === "AbortError") return;
      setError(requestError instanceof Error ? requestError.message : "Could not download crawl archive");
    } finally {
      setDownloadingArchive(false);
    }
  }

  async function handleAnalyze() {
    if (!selected) return;
    setError("");
    try {
      setAnalysis(await generateAnalysis(selected.run.id));
      pushToast("Analysis updated.", "success");
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not analyze crawl");
    }
  }

  async function handleReconstruct() {
    if (!selected) return;
    setError("");
    try {
      const created = await startReconstruction(selected.run.id);
      pushToast("Reconstruction started.", "success");
      const list = await getReconstructions(selected.run.id);
      setReconstructions(list);
      if (created.status === "completed") {
        setActiveReconstructionId(created.id);
      }
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not start reconstruction");
    }
  }

  async function loadFileTree(reconstructionId: string) {
    if (reconstructionFiles[reconstructionId]) return;
    try {
      const files = await getStudioFiles(reconstructionId);
      setReconstructionFiles((prev) => ({ ...prev, [reconstructionId]: files }));
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not load reconstruction files");
    }
  }

  function openInStudio(reconstructionId: string) {
    setActiveReconstructionId(reconstructionId);
    setTab("studio");
  }

  if (loading && !project) {
    return (
      <div className="page">
        <div className="panel" role="status" aria-label="Loading project" aria-busy="true">
          <div className="skeleton-wide" style={{ height: "48px", width: "200px" }} />
          <div className="skeleton-wide" style={{ height: "32px", width: "320px", marginTop: "12px" }} />
          <div className="skeleton-wide" style={{ height: "20px", width: "100%", marginTop: "8px" }} />
        </div>
      </div>
    );
  }
  if (!project) {
    return <div className="page"><div className="notice error" role="alert">{error || "Project not found"}</div></div>;
  }

  const completedReconstructions = reconstructions.filter((r) => r.status === "completed");
  const activeReconstruction = completedReconstructions.find((r) => r.id === activeReconstructionId) ?? completedReconstructions[0] ?? null;
  const isCrawlActive = selected ? (selected.run.status === "pending" || selected.run.status === "running") : false;

  return (
    <div className="page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">Extraction project</p>
          <h1>{project.name}</h1>
          <p className="project-target-url mono">{project.targetUrl}</p>
        </div>
        <div className="project-detail-actions">
          <span className={`status ${project.status}`}>{project.status}</span>
          <button type="button" className="secondary-button danger-outline" onClick={() => setConfirmDelete(true)}>
            <Trash2 size={15} /> Delete project
          </button>
        </div>
      </div>

      <nav className="underline-tabs" aria-label="Project sections" role="tablist">
        {PROJECT_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            aria-controls="project-tab-content"
            tabIndex={activeTab === tab.id ? 0 : -1}
            className={activeTab === tab.id ? "underline-tab active" : "underline-tab"}
            onClick={() => setTab(tab.id)}
            onKeyDown={(event) => {
              const currentIndex = PROJECT_TABS.findIndex((item) => item.id === activeTab);
              const nextIndex = event.key === "ArrowRight"
                ? (currentIndex + 1) % PROJECT_TABS.length
                : event.key === "ArrowLeft"
                  ? (currentIndex - 1 + PROJECT_TABS.length) % PROJECT_TABS.length
                  : -1;
              if (nextIndex < 0) return;
              event.preventDefault();
              const nextTab = PROJECT_TABS[nextIndex];
              setTab(nextTab.id);
              document.getElementById(`project-tab-${nextTab.id}`)?.focus();
            }}
            id={`project-tab-${tab.id}`}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      {error && <div className="notice error tab-error" role="alert">{error}</div>}

      <div
        id="project-tab-content"
        role="tabpanel"
        aria-labelledby={`project-tab-${activeTab}`}
        tabIndex={0}
      >
      {activeTab === "overview" && (
        <div className="stack-lg">
          <section className="project-summary-grid" aria-label="Project summary">
            <article>
              <span>Project status</span>
              <strong className={`status ${project.status}`}>{project.status}</strong>
              <small>Updated {new Date(project.updatedAt).toLocaleDateString()}</small>
            </article>
            <article>
              <span>Crawl runs</span>
              <strong>{runs.length}</strong>
              <small>{selected ? `Latest: ${selected.run.status}` : "No runs started"}</small>
            </article>
            <article>
              <span>Pages processed</span>
              <strong>{selected ? selected.run.pagesCrawled : "—"}</strong>
              <small>{selected ? `Max configured: ${selected.run.maxPages}` : "Start a crawl to inspect"}</small>
            </article>
            <article>
              <span>Analysis &amp; build</span>
              <strong>{analysis ? `${analysis.evidence.length} evidence` : "Not analyzed"}</strong>
              <small>{completedReconstructions.length > 0 ? `${completedReconstructions.length} starter build(s)` : "No reconstruction yet"}</small>
            </article>
          </section>

          <section className="panel form-panel">
            <div className="target-row">
              <span className="project-icon"><Globe2 size={17} /></span>
              <div>
                <small>Authorized target URL</small>
                <strong>{project.targetUrl}</strong>
              </div>
            </div>
            <div className="crawl-controls">
              <label>
                <span>Maximum pages</span>
                <input type="number" min={1} max={25} value={maxPages} onChange={(event) => setMaxPages(Number(event.target.value))} />
              </label>
              <label>
                <span>Maximum depth</span>
                <input type="number" min={0} max={3} value={maxDepth} onChange={(event) => setMaxDepth(Number(event.target.value))} />
              </label>
              <label>
                <span>Page wait</span>
                <select value={waitMode} onChange={(event) => setWaitMode(event.target.value === "patient" ? "patient" : "balanced")}>
                  <option value="balanced">Balanced</option>
                  <option value="patient">Patient (45s settle)</option>
                </select>
              </label>
              <button
                type="button"
                className="primary-button"
                onClick={() => void handleStartCrawl()}
                disabled={runs.some((run) => run.status === "pending" || run.status === "running")}
              >
                <Play size={15} />
                <span>Start crawl</span>
              </button>
            </div>
            <details className="readiness-options">
              <summary>Advanced page readiness selectors</summary>
              <div className="readiness-selector-grid">
                <label>
                  <span>Ready CSS selector (optional)</span>
                  <input value={readySelector} maxLength={256} onChange={(event) => setReadySelector(event.target.value)} placeholder="main, #app, .homepage" />
                </label>
                <label>
                  <span>Loading CSS selector (optional)</span>
                  <input value={loadingSelector} maxLength={256} onChange={(event) => setLoadingSelector(event.target.value)} placeholder=".loading, [aria-busy='true']" />
                </label>
              </div>
              <small>Wait until the ready element is visible and the loading element is gone. Built-in loader detection always runs.</small>
            </details>
          </section>
        </div>
      )}

      {activeTab === "crawl" && (
        <div className="stack-lg">
          <section className="panel form-panel">
            <div className="crawl-controls crawl-controls-inline">
              <label>
                <span>Maximum pages</span>
                <input type="number" min={1} max={25} value={maxPages} onChange={(event) => setMaxPages(Number(event.target.value))} />
              </label>
              <label>
                <span>Maximum depth</span>
                <input type="number" min={0} max={3} value={maxDepth} onChange={(event) => setMaxDepth(Number(event.target.value))} />
              </label>
              <label>
                <span>Page wait</span>
                <select value={waitMode} onChange={(event) => setWaitMode(event.target.value === "patient" ? "patient" : "balanced")}>
                  <option value="balanced">Balanced</option>
                  <option value="patient">Patient (45s settle)</option>
                </select>
              </label>
              <button
                type="button"
                className="primary-button"
                onClick={() => void handleStartCrawl()}
                disabled={runs.some((run) => run.status === "pending" || run.status === "running")}
              >
                <Play size={15} />
                <span>Start crawl</span>
              </button>
            </div>
            <details className="readiness-options">
              <summary>Advanced page readiness selectors</summary>
              <div className="readiness-selector-grid">
                <label>
                  <span>Ready CSS selector (optional)</span>
                  <input value={readySelector} maxLength={256} onChange={(event) => setReadySelector(event.target.value)} placeholder="main, #app, .homepage" />
                </label>
                <label>
                  <span>Loading CSS selector (optional)</span>
                  <input value={loadingSelector} maxLength={256} onChange={(event) => setLoadingSelector(event.target.value)} placeholder=".loading, [aria-busy='true']" />
                </label>
              </div>
              <small>Wait until the ready element is visible and the loading element is gone. Built-in loader detection always runs.</small>
            </details>
          </section>

          <div className="crawl-grid">
            <section className="panel">
              <div className="panel-heading"><h2>Crawl runs</h2></div>
              {runs.length === 0 ? (
                <div className="empty-row">No crawl runs yet</div>
              ) : (
                <div className="run-list">
                  {runs.map((run) => (
                    <button
                      type="button"
                      key={run.id}
                      className={selected?.run.id === run.id ? "run-row active" : "run-row"}
                      onClick={() => void selectRun(run.id)}
                    >
                      <span>
                        <strong>{run.pagesCrawled} / {run.maxPages} pages</strong>
                        <small>{new Date(run.createdAt).toLocaleString()}</small>
                      </span>
                      <span className={`status ${run.status}`}>{run.status}</span>
                    </button>
                  ))}
                </div>
              )}
            </section>

            <section className="panel">
              <div className="panel-heading crawl-result-heading">
                <div>
                  <h2>Discovered pages</h2>
                  {selected && (
                    <small className="muted-note">
                      Status: {selected.run.status} · {selected.run.pagesCrawled} of {selected.run.maxPages} max pages processed ({selected.pages.length} recorded)
                    </small>
                  )}
                </div>
                <div className="panel-actions">
                  {selected && isCrawlActive && (
                    <button type="button" className="secondary-button danger-outline" onClick={() => void handleCancelCrawl()}>
                      <Square size={14} />
                      <span>Cancel crawl</span>
                    </button>
                  )}
                  {selected && !isCrawlActive && (
                    <button
                      type="button"
                      className="archive-download-button"
                      onClick={() => void handleDownloadArchive()}
                      disabled={downloadingArchive}
                      aria-busy={downloadingArchive}
                    >
                      <Download size={15} />
                      <span>{downloadingArchive ? "Saving ZIP…" : "Download archive"}</span>
                      <strong>ZIP</strong>
                    </button>
                  )}
                </div>
              </div>

              {selected?.run.error && (
                <details className="notice error run-error-box">
                  <summary>Crawl error occurred — expand for details</summary>
                  <pre className="mono-wrap">{selected.run.error}</pre>
                </details>
              )}

              {!selected ? (
                <div className="empty-row">Select a crawl run to inspect pages</div>
              ) : selected.pages.length === 0 ? (
                <div className="empty-row">{isCrawlActive ? "Crawl in progress…" : "No pages recorded"}</div>
              ) : (
                <div className="page-table">
                  {selected.pages.map((page) => {
                    const isExpanded = Boolean(expandedPages[page.id]);
                    return (
                      <article key={page.id} className="expandable-page-row">
                        <div className="page-row-main">
                          <button
                            type="button"
                            className="icon-button expand-toggle"
                            aria-expanded={isExpanded}
                            aria-label={isExpanded ? `Collapse ${page.url}` : `Expand ${page.url}`}
                            onClick={() => setExpandedPages((prev) => ({ ...prev, [page.id]: !isExpanded }))}
                          >
                            {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                          </button>
                          <span className="depth-badge">D{page.depth}</span>
                          <div className="page-row-info">
                            <strong>{page.title || "Untitled page"}</strong>
                            <a href={page.url} target="_blank" rel="noreferrer">{page.url}</a>
                            {page.crawlError && <small className="crawl-error">{page.crawlError}</small>}
                          </div>
                          <span className={`status ${page.crawlError ? "failed" : ""}`}>{page.statusCode ?? "error"}</span>
                        </div>
                        {isExpanded && (
                          <div className="page-row-details">
                            <span>HTML: {formatAssetBytes(page.htmlBytes)}</span>
                            <span>Stylesheets: {page.stylesheetUrls.length}</span>
                            <span>Scripts: {page.scriptUrls.length}</span>
                            <span>Asset refs: {page.assetUrls.length}</span>
                            <span>Downloaded: {page.downloadedAssets}</span>
                            <span>Interactions: {page.interactionDiscoveryRan ? page.interactionCount : "not run"}</span>
                            {page.inaccessibleStylesheets.length > 0 && (
                              <span className="crawl-error">Inaccessible CSS: {page.inaccessibleStylesheets.length}</span>
                            )}
                            {page.discoveryLimitsReached.length > 0 && (
                              <span className="asset-warning">Limits reached: {page.discoveryLimitsReached.join(", ")}</span>
                            )}
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        </div>
      )}

      {activeTab === "assets" && (
        selected ? (
          <AssetInventoryPanel key={selected.run.id} runId={selected.run.id} runStatus={selected.run.status} pages={selected.pages} />
        ) : (
          <div className="panel empty-row">Start or select a crawl run to inspect its asset inventory.</div>
        )
      )}

      {activeTab === "structure" && (
        selected ? (
          <StructureExplorer
            key={selected.run.id}
            runId={selected.run.id}
            runStatus={selected.run.status}
            reconstructionId={activeReconstruction?.id}
            onOpenInStudio={() => activeReconstruction && openInStudio(activeReconstruction.id)}
          />
        ) : (
          <div className="panel empty-row">Complete or select a crawl run to browse its captured project files.</div>
        )
      )}

      {activeTab === "analysis" && (
        <div className="stack-lg">
          <div className="panel panel-heading">
            <div>
              <h2>Frontend analysis</h2>
              <small className="muted-note">Distinguishes observed DOM/CSS facts from heuristic/inferred detections.</small>
            </div>
            {selected?.run.status === "completed" && (
              <button type="button" className="primary-button" onClick={() => void handleAnalyze()}>
                {analysis ? "Refresh analysis" : "Analyze crawl"}
              </button>
            )}
          </div>

          {!selected ? (
            <div className="panel empty-row">Select a completed crawl run to run analysis.</div>
          ) : !analysis ? (
            <div className="panel empty-row">
              {selected.run.status === "completed"
                ? "No analysis generated for this run yet. Click Analyze crawl to inspect technologies, tokens, components, and layout."
                : "Complete a crawl run before generating analysis."}
            </div>
          ) : (
            <>
              <div className="dashboard-grid analysis-grid">
                <section className="panel">
                  <div className="panel-heading"><h2>Technologies (Inferred)</h2></div>
                  {analysis.frameworkDetections.length === 0 ? (
                    <div className="empty-row">No framework markers detected</div>
                  ) : (
                    <div className="token-list">
                      {analysis.frameworkDetections.map((detection) => (
                        <details key={detection.name} className="analysis-details">
                          <summary>
                            <strong>{detection.name}</strong>
                            <span className="tag-badge inferred">Inferred · {Math.round(detection.confidence * 100)}%</span>
                          </summary>
                          <ul className="plain-list">
                            {detection.evidence.map((ev, i) => <li key={i} className="mono-wrap">{ev}</li>)}
                          </ul>
                        </details>
                      ))}
                    </div>
                  )}
                </section>

                <section className="panel">
                  <div className="panel-heading"><h2>Design tokens (Observed)</h2></div>
                  <div className="panel-body stack-md">
                    <div>
                      <small className="muted-note">Colors ({analysis.designTokens.colors.length})</small>
                      <div className="swatch-grid">
                        {analysis.designTokens.colors.slice(0, 24).map((color) => (
                          <div key={color} className="swatch-chip" title={color}>
                            <span
                              className="swatch-dot"
                              style={isSafeCssColor(color) ? { backgroundColor: color } : undefined}
                            />
                            <span className="mono">{color}</span>
                          </div>
                        ))}
                        {analysis.designTokens.colors.length === 0 && <span className="muted-note">None observed</span>}
                      </div>
                    </div>
                    <div className="kv-grid">
                      <div><span>Font families</span><strong>{analysis.designTokens.fonts.length}</strong></div>
                      <div><span>Font sizes</span><strong>{analysis.designTokens.fontSizes.length}</strong></div>
                      <div><span>Spacing values</span><strong>{analysis.designTokens.spacing.length}</strong></div>
                    </div>
                  </div>
                </section>

                <section className="panel">
                  <div className="panel-heading"><h2>Components (Observed)</h2></div>
                  {analysis.componentSummary.length === 0 ? (
                    <div className="empty-row">No component patterns recorded</div>
                  ) : (
                    <div className="token-list">
                      {analysis.componentSummary.map((comp) => (
                        <article key={comp.kind}>
                          <strong>{comp.kind}</strong>
                          <span>{comp.count.toLocaleString()}</span>
                        </article>
                      ))}
                    </div>
                  )}
                </section>

                <section className="panel">
                  <div className="panel-heading"><h2>Layout (Observed)</h2></div>
                  <div className="token-list">
                    <article><strong>Flex containers</strong><span>{analysis.layoutSummary.flexContainers.toLocaleString()}</span></article>
                    <article><strong>Grid containers</strong><span>{analysis.layoutSummary.gridContainers.toLocaleString()}</span></article>
                  </div>
                </section>
              </div>

              <section className="panel">
                <div className="panel-heading">
                  <h2>Evidence ({analysis.evidence.length})</h2>
                  <div className="asset-filters">
                    <button type="button" className={evidenceFilter === "all" ? "secondary-button active-pill" : "secondary-button"} onClick={() => setEvidenceFilter("all")}>All</button>
                    <button type="button" className={evidenceFilter === "observed" ? "secondary-button active-pill" : "secondary-button"} onClick={() => setEvidenceFilter("observed")}>Observed</button>
                    <button type="button" className={evidenceFilter === "inferred" ? "secondary-button active-pill" : "secondary-button"} onClick={() => setEvidenceFilter("inferred")}>Inferred</button>
                  </div>
                </div>
                <div className="evidence-list">
                  {analysis.evidence
                    .filter((item) => evidenceFilter === "all" || item.kind === evidenceFilter)
                    .map((item) => (
                      <details key={item.id} className="evidence-details">
                        <summary>
                          <span className={`tag-badge ${item.kind}`}>{item.kind}</span>
                          <strong>{item.subject}</strong>
                          <small>{item.category} · {Math.round(item.confidence * 100)}%</small>
                        </summary>
                        <div className="evidence-body">
                          <p>{item.detail}</p>
                          <small className="mono-wrap">Source: {item.source}</small>
                        </div>
                      </details>
                    ))}
                </div>
              </section>
            </>
          )}
        </div>
      )}

      {activeTab === "reconstruction" && (
        <div className="stack-lg">
          <div className="panel panel-heading">
            <div>
              <h2>Reconstruction</h2>
              <small className="muted-note">Generates a generic React + Vite starter implementation, not a guaranteed pixel-perfect replication.</small>
            </div>
            <button
              type="button"
              className="primary-button"
              onClick={() => void handleReconstruct()}
              disabled={!analysis || reconstructions.some((r) => r.status === "pending" || r.status === "building")}
            >
              <Wrench size={15} />
              <span>Build React/Vite project</span>
            </button>
          </div>

          {!analysis ? (
            <div className="panel empty-row">Run Analysis on a completed crawl before building a reconstruction.</div>
          ) : reconstructions.length === 0 ? (
            <div className="panel empty-row">No reconstruction runs yet. Click Build React/Vite project to generate a starter project.</div>
          ) : (
            <div className="panel reconstruction-list">
              {reconstructions.map((reconstruction) => (
                <article key={reconstruction.id} className="reconstruction-card">
                  <div className="reconstruction-card-top">
                    <span className={`status ${reconstruction.status}`}>{reconstruction.status}</span>
                    <div>
                      <strong>React + Vite starter reconstruction</strong>
                      {reconstruction.outputPath && <small className="mono-wrap">{reconstruction.outputPath}</small>}
                      {reconstruction.error && <small className="reconstruction-error">{reconstruction.error}</small>}
                    </div>
                    <div className="panel-actions">
                      {reconstruction.status === "completed" && (
                        <>
                          <button type="button" className="secondary-button" onClick={() => void loadFileTree(reconstruction.id)}>
                            File tree
                          </button>
                          <button type="button" className="primary-button" onClick={() => openInStudio(reconstruction.id)}>
                            Open Studio
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  {reconstruction.buildOutput && (
                    <details>
                      <summary>Build output</summary>
                      <pre>{reconstruction.buildOutput}</pre>
                    </details>
                  )}
                  {reconstructionFiles[reconstruction.id] && (
                    <details open>
                      <summary>Generated files ({reconstructionFiles[reconstruction.id].length})</summary>
                      <ul className="file-tree-list mono">
                        {reconstructionFiles[reconstruction.id].map((f) => (
                          <li key={f.path}>{f.path} ({formatAssetBytes(f.size)})</li>
                        ))}
                      </ul>
                    </details>
                  )}
                </article>
              ))}
            </div>
          )}
        </div>
      )}

      {activeTab === "studio" && (
        activeReconstruction ? (
          <StudioWorkspace reconstruction={activeReconstruction} onError={setError} />
        ) : (
          <div className="panel empty-row">
            Complete a React + Vite reconstruction first, then open it in Studio.
          </div>
        )
      )}
      </div>

      <Modal open={confirmDelete} title="Delete project" onClose={() => !deletingProject && setConfirmDelete(false)}>
        <div className="stack-md">
          <p>
            Delete <strong>{project.name}</strong>, its crawl history, assets, analysis records, and local reconstruction files?
            This cannot be undone.
          </p>
          <div className="form-actions">
            <button type="button" className="secondary-button" disabled={deletingProject} onClick={() => setConfirmDelete(false)}>
              Cancel
            </button>
            <button type="button" className="primary-button danger-solid" disabled={deletingProject} onClick={() => void handleDeleteProject()}>
              {deletingProject ? "Deleting…" : "Delete project"}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
