import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Link, Navigate, NavLink, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import {
  Activity,
  Database,
  FolderKanban,
  Globe2,
  HardDrive,
  LayoutDashboard,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Radio,
  RefreshCw,
  Sparkles,
  Terminal,
  Trash2,
  X
} from "lucide-react";
import type { AiProviderStatus, AiTask, LocalAuthStatus, PlatformStatus, Project } from "@extractor/shared";
import {
  createAiTask,
  createProject,
  deleteProject,
  getAiStatus,
  getAiTasks,
  getHealth,
  getLocalAuth,
  getPlatformStatus,
  getProjects
} from "./api";
import { CreateProjectModal } from "./components/CreateProjectModal";
import { Modal } from "./components/Modal";
import { Skeleton } from "./components/Skeleton";
import { ToastProvider, useToast } from "./components/Toast";
import { ProjectDetailPage } from "./pages/ProjectDetailPage";

type TopbarContextValue = {
  projectTitle: string | null;
  setProjectTitle: (title: string | null) => void;
};

const TopbarContext = createContext<TopbarContextValue>({
  projectTitle: null,
  setProjectTitle: () => {}
});

function AppLayout({ children }: { children: React.ReactNode }) {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [projectTitle, setProjectTitle] = useState<string | null>(null);
  const location = useLocation();

  useEffect(() => {
    setMobileMenuOpen(false);
    if (!location.pathname.startsWith("/projects/")) {
      setProjectTitle(null);
    }
  }, [location.pathname]);

  let topbarTitle = "Overview";
  let breadcrumb: Array<{ label: string; to?: string }> = [
    { label: "Workspace", to: "/" },
    { label: "Overview" }
  ];
  let topbarAction: React.ReactNode = null;

  if (location.pathname === "/projects") {
    topbarTitle = "Projects";
    breadcrumb = [{ label: "Workspace", to: "/" }, { label: "Projects" }];
    topbarAction = (
      <Link className="secondary-button topbar-cta" to="/projects/new">
        <Plus size={15} />
        <span>New project</span>
      </Link>
    );
  } else if (location.pathname === "/projects/new") {
    topbarTitle = "New project";
    breadcrumb = [{ label: "Projects", to: "/projects" }, { label: "New project" }];
    topbarAction = (
      <Link className="secondary-button topbar-cta" to="/projects">
        <span>All projects</span>
      </Link>
    );
  } else if (location.pathname.startsWith("/projects/")) {
    topbarTitle = projectTitle ?? "Project detail";
    breadcrumb = [{ label: "Projects", to: "/projects" }, { label: topbarTitle }];
    topbarAction = (
      <Link className="secondary-button topbar-cta" to="/projects">
        <span>All projects</span>
      </Link>
    );
  } else if (location.pathname === "/settings" || location.pathname === "/ai") {
    topbarTitle = "AI Configuration";
    breadcrumb = [{ label: "Workspace", to: "/" }, { label: "AI Configuration" }];
    topbarAction = null;
  }

  return (
    <TopbarContext.Provider value={{ projectTitle, setProjectTitle }}>
      <div className={`app-shell${collapsed ? " collapsed" : ""}${mobileMenuOpen ? " mobile-menu-open" : ""}`}>
        <aside className="sidebar">
          <Link className="brand" to="/" aria-label="Scrawler overview" onClick={() => setMobileMenuOpen(false)}>
            <span className="brand-mark"><Terminal size={16} aria-hidden="true" /></span>
            <span className="brand-name">SCrawler</span>
          </Link>
          <nav className="main-nav" id="primary-navigation" aria-label="Main navigation">
            <NavLink to="/" end title="Overview" aria-label="Overview" onClick={() => setMobileMenuOpen(false)}>
              <LayoutDashboard size={18} />
              <span>Overview</span>
            </NavLink>
            <NavLink to="/projects" title="Projects" aria-label="Projects" onClick={() => setMobileMenuOpen(false)}>
              <FolderKanban size={18} />
              <span>Projects</span>
            </NavLink>
            <NavLink to="/settings" title="AI Configuration" aria-label="AI Configuration" onClick={() => setMobileMenuOpen(false)}>
              <Sparkles size={18} />
              <span>AI Configuration</span>
            </NavLink>
          </nav>
          <div className="sidebar-node">
            <HardDrive size={16} aria-hidden="true" />
            <span><strong>Local node</strong><small>This machine</small></span>
          </div>
          <button
            type="button"
            className="collapse-button"
            onClick={() => setCollapsed((value) => !value)}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!collapsed}
          >
            {collapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
          </button>
        </aside>
        {mobileMenuOpen && (
          <button
            type="button"
            className="mobile-menu-backdrop"
            aria-label="Close navigation menu"
            onClick={() => setMobileMenuOpen(false)}
          />
        )}
        <div className="workspace">
          <header className="topbar">
            <div className="mobile-topbar-controls">
              <Link className="mobile-brand" to="/" aria-label="SCrawler overview" onClick={() => setMobileMenuOpen(false)}>
                <span className="brand-mark"><Terminal size={16} aria-hidden="true" /></span>
                <span>SCrawler</span>
              </Link>
              <button
                type="button"
                className="mobile-menu-toggle"
                aria-label={mobileMenuOpen ? "Close navigation menu" : "Open navigation menu"}
                aria-controls="primary-navigation"
                aria-expanded={mobileMenuOpen}
                onClick={() => setMobileMenuOpen((open) => !open)}
              >
                {mobileMenuOpen ? <X size={18} /> : <Menu size={18} />}
              </button>
            </div>
            <div className="topbar-context">
              <nav className="topbar-breadcrumb" aria-label="Breadcrumb">
                {breadcrumb.map((item, index) => (
                  <span key={`${item.label}-${index}`} className="topbar-crumb">
                    {index > 0 && <span aria-hidden="true">/</span>}
                    {item.to ? <Link to={item.to}>{item.label}</Link> : <span>{item.label}</span>}
                  </span>
                ))}
              </nav>
              <strong className="topbar-title">{topbarTitle}</strong>
            </div>
            {topbarAction && <div className="topbar-actions">{topbarAction}</div>}
          </header>
          <main>{children}</main>
        </div>
      </div>
    </TopbarContext.Provider>
  );
}

function Dashboard() {
  const navigate = useNavigate();
  const [projects, setProjects] = useState<Project[]>([]);
  const [platformStatus, setPlatformStatus] = useState<PlatformStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [hasLoadedData, setHasLoadedData] = useState(false);
  const [error, setError] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<Date | null>(null);
  const [health, setHealth] = useState<{ status: string; database: string; timestamp: string } | null>(null);
  const [healthError, setHealthError] = useState("");
  const [healthCheckedAt, setHealthCheckedAt] = useState<Date | null>(null);
  const dataRequestInFlight = useRef(false);
  const healthRequestInFlight = useRef(false);

  async function refresh(showLoading = true, manual = false) {
    if (dataRequestInFlight.current) return;
    dataRequestInFlight.current = true;
    if (showLoading) setLoading(true);
    if (manual) setRefreshing(true);
    try {
      const [loadedProjects, loadedStatus] = await Promise.all([getProjects(), getPlatformStatus()]);
      setProjects(loadedProjects);
      setPlatformStatus(loadedStatus);
      setHasLoadedData(true);
      setLastUpdatedAt(new Date());
      setError("");
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not load overview");
    } finally {
      if (showLoading) setLoading(false);
      if (manual) setRefreshing(false);
      dataRequestInFlight.current = false;
    }
  }

  async function refreshHealth() {
    if (healthRequestInFlight.current) return;
    healthRequestInFlight.current = true;
    try {
      setHealth(await getHealth());
      setHealthError("");
    } catch (requestError) {
      setHealth(null);
      setHealthError(requestError instanceof Error ? requestError.message : "Health check failed");
    } finally {
      setHealthCheckedAt(new Date());
      healthRequestInFlight.current = false;
    }
  }

  useEffect(() => {
    void refresh();
    const interval = window.setInterval(() => { void refresh(false); }, 15000);
    return () => window.clearInterval(interval);
  }, []);

  useEffect(() => {
    void refreshHealth();
    const interval = window.setInterval(() => { void refreshHealth(); }, 15000);
    return () => window.clearInterval(interval);
  }, []);

  const crawlStatusFor = (project: Project) => project.latestCrawl?.status ?? project.status;
  const activeCrawls = hasLoadedData
    ? projects.filter((project) => ["pending", "running", "crawling"].includes(crawlStatusFor(project)))
    : [];
  const apiState = !healthCheckedAt
    ? "Checking"
    : health
      ? health.status === "ok" ? "Healthy" : "Issue"
      : "No response";
  const databaseState = !healthCheckedAt
    ? "Checking"
    : health
      ? health.database === "connected" ? "Healthy" : "Issue"
      : "No response";
  const healthProblems = [
    healthError,
    health && health.status !== "ok" ? `API reports status "${health.status}".` : "",
    health && health.database !== "connected" ? `Database reports status "${health.database}".` : ""
  ].filter(Boolean);
  const hostnameFor = (targetUrl: string) => {
    try {
      return new URL(targetUrl).hostname;
    } catch {
      return targetUrl;
    }
  };
  const statusLabel = (status: string) => {
    if (status === "crawling" || status === "running") return "Running";
    return status.charAt(0).toUpperCase() + status.slice(1);
  };

  return (
    <div className="page dashboard-page">
      <div className="page-heading">
        <div>
          <h1>Overview</h1>
          <p className="dashboard-subtitle">Monitor crawls and pick up recent projects.</p>
        </div>
        <div className="dashboard-heading-actions">
          <button type="button" className="primary-button" onClick={() => setCreateOpen(true)}>
            <Plus size={17} /> New project
          </button>
        </div>
      </div>

      <section className="service-strip" aria-label="Local service status">
        <div className="service-strip-item">
          <Activity size={16} aria-hidden="true" />
          <span className="service-strip-label">API</span>
          <strong className={`service-state ${apiState === "Healthy" ? "healthy" : apiState === "Issue" ? "issue" : "unknown"}`}>
            {apiState}
          </strong>
        </div>
        <div className="service-strip-item">
          <Database size={16} aria-hidden="true" />
          <span className="service-strip-label">Database</span>
          <strong className={`service-state ${databaseState === "Healthy" ? "healthy" : databaseState === "Issue" ? "issue" : "unknown"}`}>
            {databaseState}
          </strong>
        </div>
        <div className="service-strip-checked">
          <span>Last check</span>
          <strong className="mono">{healthCheckedAt ? healthCheckedAt.toLocaleTimeString() : "Waiting for check"}</strong>
        </div>
        <button
          type="button"
          className="secondary-button service-refresh"
          disabled={refreshing}
          onClick={() => {
            void refresh(false, true);
            void refreshHealth();
          }}
        >
          <RefreshCw size={15} aria-hidden="true" />
          {refreshing ? "Refreshing…" : "Refresh"}
        </button>
        {healthProblems.length > 0 && (
          <p className="service-strip-problem" role="status">{healthProblems.join(" ")}</p>
        )}
      </section>

      {error && (
        <div className="notice error dashboard-data-error" role="alert">
          {hasLoadedData
            ? `Dashboard refresh failed; showing the last successful data. ${error}`
            : `Dashboard data could not be loaded. ${error}`}
        </div>
      )}

      <section
        className={`panel crawl-queue-panel${hasLoadedData && activeCrawls.length === 0 ? " is-idle" : ""}`}
        aria-label="Crawl queue"
      >
        {hasLoadedData && activeCrawls.length === 0 ? (
          <div className="queue-idle">No crawls running right now.</div>
        ) : (
          <>
            <div className="panel-heading">
              <h2><Radio size={16} aria-hidden="true" /> Crawl queue</h2>
              <span className="queue-count mono">
                {hasLoadedData ? `${activeCrawls.length} active` : "— active"}
              </span>
            </div>
            {!hasLoadedData ? (
              <div className="queue-load-state">
                {loading ? "Loading crawl status…" : "Crawl status unavailable until project data loads."}
              </div>
            ) : (
              <div className="crawl-queue-list">
                {activeCrawls.map((project) => {
                  const crawl = project.latestCrawl;
                  const maxPages = crawl?.maxPages ?? 0;
                  const pagesCrawled = crawl?.pagesCrawled ?? 0;
                  const canShowPageMeter = Boolean(crawl && maxPages > 0);
                  const meterValue = Math.min(maxPages, Math.max(0, pagesCrawled));
                  return (
                    <Link className="crawl-queue-item" key={project.id} to={`/projects/${project.id}`}>
                      <span className="crawl-queue-project">
                        <strong>{project.name}</strong>
                        <small className="mono">{hostnameFor(project.targetUrl)}</small>
                      </span>
                      <span className={`status ${crawlStatusFor(project)}`}>
                        {statusLabel(crawlStatusFor(project))}
                      </span>
                      <span className="crawl-queue-count">
                        {canShowPageMeter
                          ? `${pagesCrawled} pages captured · Limit: ${maxPages} pages`
                          : "Page limit not available"}
                      </span>
                      {canShowPageMeter && (
                        <span
                          className="crawl-page-meter"
                          role="meter"
                          aria-label={`${project.name}: pages captured`}
                          aria-valuenow={meterValue}
                          aria-valuemin={0}
                          aria-valuemax={maxPages}
                        >
                          <span style={{ width: `${(meterValue / maxPages) * 100}%` }} />
                        </span>
                      )}
                    </Link>
                  );
                })}
              </div>
            )}
          </>
        )}
      </section>

      <section className="panel recent-projects-panel" aria-label="Recent projects">
        <div className="panel-heading">
          <h2>Recent projects</h2>
          <Link className="text-button" to="/projects">View all</Link>
        </div>
        {loading && !hasLoadedData ? (
          <div className="empty-row">Loading projects…</div>
        ) : !hasLoadedData ? (
          <div className="empty-row">Projects are unavailable until dashboard data loads.</div>
        ) : projects.length === 0 ? (
          <div className="empty-state">
            <span className="empty-icon"><FolderKanban size={22} /></span>
            <div>
              <h3>No projects yet</h3>
              <p>Create a project to inspect an authorized public website.</p>
            </div>
            <button type="button" className="secondary-button" onClick={() => setCreateOpen(true)}>
              Create project
            </button>
          </div>
        ) : (
          <>
            <div className="project-list-header">
              <span>Project</span>
              <span>Crawl status</span>
              <span>Updated</span>
            </div>
            <div className="project-list-inner">
              {projects.slice(0, 6).map((project) => {
                const status = crawlStatusFor(project);
                return (
                  <Link
                    className="project-row"
                    key={project.id}
                    to={`/projects/${project.id}`}
                    aria-label={`${project.name}, ${hostnameFor(project.targetUrl)}, crawl status ${statusLabel(status)}, updated ${new Date(project.updatedAt).toLocaleDateString()}`}
                  >
                    <span className="project-row-identity">
                      <span className="project-icon"><Globe2 size={16} aria-hidden="true" /></span>
                      <span className="project-row-copy">
                        <strong>{project.name}</strong>
                        <small className="mono">{hostnameFor(project.targetUrl)}</small>
                      </span>
                    </span>
                    <span className={`status ${status}`}>{statusLabel(status)}</span>
                    <time dateTime={project.updatedAt}>{new Date(project.updatedAt).toLocaleDateString()}</time>
                  </Link>
                );
              })}
            </div>
          </>
        )}
      </section>

      {hasLoadedData && platformStatus && (
        <section className="workspace-totals" aria-label="Workspace totals">
          {([
            ["Projects", platformStatus.projects],
            ["Crawl runs", platformStatus.crawlRuns],
            ["Reconstructions", platformStatus.reconstructionRuns],
            ["Validations", platformStatus.validationRuns]
          ] as Array<[string, number | undefined]>).map(([label, total]) => (
            typeof total === "number" && (
              <div className="workspace-total" key={label}>
                <span>{label}</span>
                <strong className="mono">{total.toLocaleString()}</strong>
              </div>
            )
          ))}
          {lastUpdatedAt && (
            <span className="workspace-totals-updated">
              Snapshot <time dateTime={lastUpdatedAt.toISOString()}>{lastUpdatedAt.toLocaleTimeString()}</time>
            </span>
          )}
        </section>
      )}


      <CreateProjectModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(project) => {
          setCreateOpen(false);
          navigate(`/projects/${project.id}`);
        }}
      />
    </div>
  );
}

function Projects() {
  const navigate = useNavigate();
  const { pushToast } = useToast();
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<Project | null>(null);
  const [deleting, setDeleting] = useState(false);

  async function refresh() {
    setLoading(true);
    setError("");
    try {
      setProjects(await getProjects());
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not load projects");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void refresh(); }, []);

  async function confirmDelete() {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      const result = await deleteProject(pendingDelete.id);
      setPendingDelete(null);
      setProjects((current) => current.filter((project) => project.id !== pendingDelete.id));
      pushToast(
        result.cleanupWarnings.length > 0
          ? `Deleted "${pendingDelete.name}". ${result.cleanupWarnings.join(" ")}`
          : `Deleted "${pendingDelete.name}"`,
        result.cleanupWarnings.length > 0 ? "info" : "success"
      );
    } catch (requestError) {
      const msg = requestError instanceof Error ? requestError.message : "Could not delete project";
      setError(msg);
      pushToast(msg, "error");
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">Library</p>
          <h1>Projects</h1>
        </div>
        <button type="button" className="primary-button" onClick={() => setCreateOpen(true)}>
          <Plus size={17} /> New project
        </button>
      </div>

      {error && <div className="notice error" role="alert">{error}</div>}

      {loading ? (
        <div className="project-card-grid" aria-label="Loading projects">
          <div className="panel skeleton-wide" style={{ height: "260px" }} />
          <div className="panel skeleton-wide" style={{ height: "260px" }} />
          <div className="panel skeleton-wide" style={{ height: "260px" }} />
        </div>
      ) : projects.length === 0 ? (
        <div className="panel empty-state">
          <span className="empty-icon"><FolderKanban size={22} /></span>
          <div>
            <h3>No projects yet</h3>
            <p>Create one to begin inspecting an authorized public website.</p>
          </div>
          <button type="button" className="secondary-button" onClick={() => setCreateOpen(true)}>
            Create project
          </button>
        </div>
      ) : (
        <div className="project-card-grid">
          {projects.map((project) => {
            const crawlStatus = project.latestCrawl?.status ?? project.status;
            return (
              <article key={project.id} className="panel project-card">
                <div className="project-card-header">
                  <Link to={`/projects/${project.id}`} className="project-card-title">
                    <span className="project-icon"><Globe2 size={17} /></span>
                    <div>
                      <strong>{project.name}</strong>
                      <small className="mono">{project.targetUrl}</small>
                    </div>
                  </Link>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Delete ${project.name}`}
                    onClick={() => setPendingDelete(project)}
                  >
                    <Trash2 size={15} />
                  </button>
                </div>

                <dl className="project-card-meta">
                  <div>
                    <dt>Last crawl</dt>
                    <dd><span className={`status ${crawlStatus}`}>{crawlStatus}</span></dd>
                  </div>
                  <div>
                    <dt>Pages</dt>
                    <dd>
                      {project.latestCrawl
                        ? `${project.latestCrawl.pagesCrawled} / ${project.latestCrawl.maxPages}`
                        : "No crawls yet"}
                    </dd>
                  </div>
                  <div>
                    <dt>Analysis</dt>
                    <dd>
                      {project.latestAnalysis
                        ? `${project.latestAnalysis.frameworkNames.length > 0 ? project.latestAnalysis.frameworkNames.join(", ") : "Observed tokens"} · ${project.latestAnalysis.evidenceCount} evidence`
                        : "Not analyzed"}
                    </dd>
                  </div>
                </dl>

                <div className="project-card-footer">
                  <time>Updated {new Date(project.updatedAt).toLocaleDateString()}</time>
                  <Link className="secondary-button" to={`/projects/${project.id}`}>Open project</Link>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <CreateProjectModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(project) => {
          setCreateOpen(false);
          navigate(`/projects/${project.id}`);
        }}
      />

      <Modal
        open={Boolean(pendingDelete)}
        title="Delete project"
        onClose={() => setPendingDelete(null)}
      >
        {pendingDelete && (
          <div className="stack-md">
            <p>
              Delete <strong>{pendingDelete.name}</strong> and its local crawl records? This action cannot be undone.
            </p>
            <div className="form-actions">
              <button type="button" className="secondary-button" onClick={() => setPendingDelete(null)}>Cancel</button>
              <button type="button" className="primary-button danger-solid" disabled={deleting} onClick={() => void confirmDelete()}>
                {deleting ? "Deleting…" : "Delete project"}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

function NewProject() {
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [targetUrl, setTargetUrl] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError("");
    try {
      const project = await createProject(name, targetUrl);
      navigate(`/projects/${project.id}`);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not create project");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="page narrow">
      <div className="page-heading">
        <div>
          <p className="eyebrow">New extraction</p>
          <h1>Create project</h1>
        </div>
      </div>
      <form className="panel form-panel" onSubmit={submit}>
        {error && <div className="notice error" role="alert">{error}</div>}
        <label>
          <span>Project name</span>
          <input required maxLength={120} value={name} onChange={(event) => setName(event.target.value)} placeholder="Acme website analysis" />
        </label>
        <label>
          <span>Target URL</span>
          <input required type="url" value={targetUrl} onChange={(event) => setTargetUrl(event.target.value)} placeholder="https://example.com" />
        </label>
        <div className="notice">
          <strong>Authorized use only.</strong> Enter a publicly accessible website you own or have permission to inspect.
        </div>
        <div className="form-actions">
          <Link className="secondary-button" to="/projects">Cancel</Link>
          <button className="primary-button" disabled={submitting}>{submitting ? "Creating…" : "Create project"}</button>
        </div>
      </form>
    </div>
  );
}

function ProjectRouteWrapper() {
  const { setProjectTitle } = useContext(TopbarContext);
  return <ProjectDetailPage onProjectLoaded={setProjectTitle} />;
}

function AiSettings() {
  const [status, setStatus] = useState<AiProviderStatus | null>(null);
  const [auth, setAuth] = useState<LocalAuthStatus | null>(null);
  const [tasks, setTasks] = useState<AiTask[]>([]);
  const [prompt, setPrompt] = useState("");
  const [taskType, setTaskType] = useState<"explain" | "diagnose" | "plan">("explain");
  const [sharingEnabled, setSharingEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  async function refresh() {
    setLoading(true);
    try {
      const [aiStatus, aiTasks, localAuth] = await Promise.all([
        getAiStatus(),
        getAiTasks(),
        getLocalAuth()
      ]);
      setStatus(aiStatus);
      setTasks(aiTasks);
      setAuth(localAuth);
      setError("");
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not load AI configuration");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void refresh(); }, []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError("");
    try {
      await createAiTask({ taskType, prompt, sharingEnabled });
      setPrompt("");
      await refresh();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not create AI task");
    }
  }

  return (
    <div className="page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">Optional server integration</p>
          <h1>AI Configuration</h1>
        </div>
      </div>

      {error && <div className="notice error" role="alert">{error}</div>}

      <section className="panel ai-status" aria-label="AI provider status">
        <div>
          <span>Auth mode</span>
          <strong>{loading ? "Loading…" : auth?.mode ?? "Unavailable"}</strong>
        </div>
        <div>
          <span>Provider</span>
          <strong>{loading ? "Loading…" : status?.configured ? status.provider : "Disabled"}</strong>
        </div>
        <div>
          <span>Model</span>
          <strong>{loading ? "Loading…" : status?.model ?? "Not configured"}</strong>
        </div>
        <div>
          <span>Token usage</span>
          <strong>{status ? `${status.usageTokens.toLocaleString()} / ${status.budgetTokens.toLocaleString()}` : "0 / 0"}</strong>
        </div>
        <div>
          <span>Data sharing</span>
          <strong>{status?.sharingEnabled ? "Opt-in required" : "Disabled"}</strong>
        </div>
      </section>

      <div className="notice ai-note">
        Credentials are configured server-side only and are never exposed in the browser. Supported tasks: Explain, Diagnose, Plan.
      </div>

      <form className="panel form-panel ai-form" onSubmit={submit}>
        <label>
          <span>Task type</span>
          <select value={taskType} onChange={(event) => setTaskType(event.target.value as "explain" | "diagnose" | "plan")}>
            <option value="explain">Explain</option>
            <option value="diagnose">Diagnose</option>
            <option value="plan">Plan</option>
          </select>
        </label>
        <label>
          <span>Prompt</span>
          <textarea
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            minLength={10}
            maxLength={4000}
            placeholder="Ask for a review of the supplied text..."
          />
        </label>
        <label className="checkbox-label">
          <input type="checkbox" checked={sharingEnabled} onChange={(event) => setSharingEnabled(event.target.checked)} />
          <span>I explicitly authorize this prompt to be sent to the server-configured provider</span>
        </label>
        <div className="form-actions">
          <button className="primary-button" disabled={!status?.configured || !sharingEnabled}>
            Create AI task
          </button>
        </div>
      </form>

      <section className="panel ai-history">
        <div className="panel-heading"><h2>Task history</h2></div>
        {tasks.length === 0 ? (
          <div className="empty-row">No AI tasks recorded</div>
        ) : (
          tasks.map((task) => (
            <article key={task.id}>
              <span className={`status ${task.status}`}>{task.status}</span>
              <div>
                <strong>{task.taskType}</strong>
                <small>{task.promptSummary}</small>
                <small>{new Date(task.createdAt).toLocaleString()}</small>
              </div>
              {task.response && <p>{task.response}</p>}
              {task.error && <small className="reconstruction-error">{task.error}</small>}
            </article>
          ))
        )}
      </section>
    </div>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <AppLayout>
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/projects" element={<Projects />} />
          <Route path="/projects/new" element={<NewProject />} />
          <Route path="/projects/:id" element={<ProjectRouteWrapper />} />
          <Route path="/settings" element={<AiSettings />} />
          <Route path="/ai" element={<AiSettings />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </AppLayout>
    </ToastProvider>
  );
}
