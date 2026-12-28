import type { AiProviderStatus, AiTask, AnalysisReport, CrawledPage, CrawlAssetFilters, CrawlAssetListResult, CrawlReadinessOptions, CrawlRun, CrawlStructureResponse, LocalAuthStatus, Notification, PlatformStatus, Project, ReconstructionRun, StudioCheckpoint, StudioFile, ValidationRun } from "@extractor/shared";

async function responseError(response: Response, fallback: string): Promise<Error> {
  try {
    const data = await response.json() as { error?: { message?: string } };
    return new Error(data.error?.message ?? `${fallback} (HTTP ${response.status})`);
  } catch {
    return new Error(`${fallback} (HTTP ${response.status})`);
  }
}

export async function getProjects(): Promise<Project[]> {
  const response = await fetch("/api/projects");
  if (!response.ok) throw new Error("Could not load projects");
  const data = await response.json() as { projects: Project[] };
  return data.projects;
}

export async function createProject(name: string, targetUrl: string): Promise<Project> {
  const response = await fetch("/api/projects", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, targetUrl })
  });
  const data = await response.json() as { project?: Project; error?: { message: string } };
  if (!response.ok) throw new Error(data.error?.message ?? `Could not create project (HTTP ${response.status})`);
  if (!data.project) throw new Error("Project creation returned no persisted project record");
  return data.project;
}

export async function deleteProject(id: string): Promise<{ cleanupWarnings: string[] }> {
  const response = await fetch(`/api/projects/${id}`, { method: "DELETE" });
  if (!response.ok) throw await responseError(response, "Could not delete project");
  if (response.status === 204) return { cleanupWarnings: [] };
  return await response.json() as { cleanupWarnings: string[] };
}

export async function getCrawlStructure(
  runId: string,
  options: { limit?: number; offset?: number; query?: string } = {}
): Promise<CrawlStructureResponse> {
  const params = new URLSearchParams();
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  if (options.offset !== undefined) params.set("offset", String(options.offset));
  if (options.query) params.set("q", options.query);
  const suffix = params.size ? `?${params.toString()}` : "";
  const response = await fetch(`/api/crawl-runs/${encodeURIComponent(runId)}/structure${suffix}`);
  if (!response.ok) throw await responseError(response, "Could not load crawl structure");
  return await response.json() as CrawlStructureResponse;
}

export function getCrawlPreviewPageUrl(runId: string, pageId: string): string {
  return `/api/crawl-runs/${encodeURIComponent(runId)}/preview-pages/${encodeURIComponent(pageId)}`;
}

export function getCrawlPreviewAssetUrl(runId: string, assetId: string): string {
  return `/api/crawl-runs/${encodeURIComponent(runId)}/preview-assets/${encodeURIComponent(assetId)}`;
}

export interface CrawlFormattingResult {
  relativePath: string;
  operation: "preview" | "apply";
  status: "formatted" | "skipped" | "failed";
  reason?: string;
  message?: string;
  diff?: string;
}

export interface CrawlFormattingResponse {
  operation: "preview" | "apply";
  mode: "file" | "folder" | "project";
  results: CrawlFormattingResult[];
  totalFiles: number;
  summary: { formatted: number; skipped: number; failed: number };
  formattedProjectAvailable: boolean;
}

export async function formatCrawlProject(
  runId: string,
  input: { operation: "preview" | "apply"; mode: "file" | "folder" | "project"; path?: string }
): Promise<CrawlFormattingResponse> {
  const response = await fetch(`/api/crawl-runs/${encodeURIComponent(runId)}/format`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input)
  });
  if (!response.ok) throw await responseError(response, "Could not format the captured project");
  return await response.json() as CrawlFormattingResponse;
}

export function getCrawlFormattedArchiveUrl(runId: string): string {
  return `/api/crawl-runs/${encodeURIComponent(runId)}/formatted.zip`;
}

export async function getProject(id: string): Promise<Project> {
  const response = await fetch(`/api/projects/${id}`);
  if (!response.ok) throw new Error("Could not load project");
  return (await response.json() as { project: Project }).project;
}

export async function startCrawl(
  id: string,
  maxPages: number,
  maxDepth: number,
  readiness: CrawlReadinessOptions
): Promise<CrawlRun> {
  const response = await fetch(`/api/projects/${id}/crawl`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ maxPages, maxDepth, ...readiness })
  });
  const data = await response.json() as { run?: CrawlRun; error?: { message: string } };
  if (!response.ok) throw new Error(data.error?.message ?? "Could not start crawl");
  return data.run!;
}

export async function getCrawlRuns(id: string): Promise<CrawlRun[]> {
  const response = await fetch(`/api/projects/${id}/crawl-runs`);
  if (!response.ok) throw new Error("Could not load crawl runs");
  return (await response.json() as { runs: CrawlRun[] }).runs;
}

export async function getCrawlRun(id: string): Promise<{ run: CrawlRun; pages: CrawledPage[] }> {
  const response = await fetch(`/api/crawl-runs/${id}`);
  if (!response.ok) throw new Error("Could not load crawl run");
  return await response.json() as { run: CrawlRun; pages: CrawledPage[] };
}

export async function getCrawlAssets(id: string, filters: CrawlAssetFilters = {}): Promise<CrawlAssetListResult> {
  const query = new URLSearchParams();
  if (filters.category) query.set("category", filters.category);
  if (filters.status) query.set("status", filters.status);
  if (filters.mime) query.set("mime", filters.mime);
  if (filters.sourcePage) query.set("sourcePage", filters.sourcePage);
  if (filters.sortBy) query.set("sortBy", filters.sortBy);
  if (filters.sortDir) query.set("sortDir", filters.sortDir);
  if (filters.limit !== undefined) query.set("limit", String(filters.limit));
  if (filters.offset !== undefined) query.set("offset", String(filters.offset));
  const suffix = query.size > 0 ? `?${query.toString()}` : "";
  const response = await fetch(`/api/crawl-runs/${encodeURIComponent(id)}/assets${suffix}`);
  const data = await response.json() as CrawlAssetListResult | { error?: { message?: string } };
  if (!response.ok) {
    const message = "error" in data ? data.error?.message : undefined;
    throw new Error(message ?? "Could not load crawl assets");
  }
  return data as CrawlAssetListResult;
}

export function getCrawlAssetContentUrl(runId: string, assetId: string): string {
  return `/api/crawl-runs/${encodeURIComponent(runId)}/assets/${encodeURIComponent(assetId)}/content`;
}

export async function fetchCrawlArchive(id: string): Promise<Response> {
  const response = await fetch(`/api/crawl-runs/${encodeURIComponent(id)}/archive.zip`);
  if (!response.ok) {
    let message = `Could not download crawl archive (HTTP ${response.status})`;
    if (response.headers.get("content-type")?.includes("application/json")) {
      const data = await response.json() as { error?: { message?: string } };
      message = data.error?.message ?? message;
    }
    throw new Error(message);
  }
  return response;
}

export async function cancelCrawl(id: string): Promise<CrawlRun> {
  const response = await fetch(`/api/crawl-runs/${id}/cancel`, { method: "POST" });
  if (!response.ok) throw new Error("Could not cancel crawl");
  return (await response.json() as { run: CrawlRun }).run;
}

export async function generateAnalysis(id: string): Promise<AnalysisReport> {
  const response = await fetch(`/api/crawl-runs/${id}/analyze`, { method: "POST" });
  const data = await response.json() as { report?: AnalysisReport; error?: { message: string } };
  if (!response.ok) throw new Error(data.error?.message ?? "Could not generate analysis");
  return data.report!;
}

export async function getAnalysis(id: string): Promise<AnalysisReport | null> {
  const response = await fetch(`/api/crawl-runs/${id}/analysis`);
  if (response.status === 204 || response.status === 404) return null;
  if (!response.ok) throw new Error("Could not load analysis");
  return (await response.json() as { report: AnalysisReport }).report;
}

export async function startReconstruction(id: string): Promise<ReconstructionRun> {
  const response = await fetch(`/api/crawl-runs/${id}/reconstruct`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}"
  });
  const data = await response.json() as { reconstruction?: ReconstructionRun; error?: { message: string } };
  if (!response.ok) throw new Error(data.error?.message ?? "Could not start reconstruction");
  return data.reconstruction!;
}

export async function getReconstructions(id: string): Promise<ReconstructionRun[]> {
  const response = await fetch(`/api/crawl-runs/${id}/reconstructions`);
  if (!response.ok) throw new Error("Could not load reconstructions");
  return (await response.json() as { reconstructions: ReconstructionRun[] }).reconstructions;
}

export async function getStudioFiles(reconstructionId: string): Promise<StudioFile[]> {
  const response = await fetch(`/api/reconstructions/${reconstructionId}/files`);
  if (!response.ok) throw new Error("Could not load reconstruction files");
  return (await response.json() as { files: StudioFile[] }).files;
}

export async function getStudioFile(reconstructionId: string, filePath: string): Promise<string> {
  const response = await fetch(`/api/reconstructions/${reconstructionId}/file?path=${encodeURIComponent(filePath)}`);
  if (!response.ok) throw new Error("Could not load file");
  return (await response.json() as { content: string }).content;
}

export async function saveStudioFile(reconstructionId: string, filePath: string, content: string): Promise<void> {
  const response = await fetch(`/api/reconstructions/${reconstructionId}/file`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: filePath, content })
  });
  if (!response.ok) throw new Error("Could not save file");
}

export async function buildStudio(reconstructionId: string): Promise<{ success: boolean; output: string }> {
  const response = await fetch(`/api/reconstructions/${reconstructionId}/build`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}"
  });
  return await response.json() as { success: boolean; output: string };
}

export async function getCheckpoints(reconstructionId: string): Promise<StudioCheckpoint[]> {
  const response = await fetch(`/api/reconstructions/${reconstructionId}/checkpoints`);
  if (!response.ok) throw new Error("Could not load checkpoints");
  return (await response.json() as { checkpoints: StudioCheckpoint[] }).checkpoints;
}

export async function createCheckpoint(reconstructionId: string, label: string): Promise<StudioCheckpoint> {
  const response = await fetch(`/api/reconstructions/${reconstructionId}/checkpoints`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ label })
  });
  if (!response.ok) throw new Error("Could not create checkpoint");
  return (await response.json() as { checkpoint: StudioCheckpoint }).checkpoint;
}

export async function restoreCheckpoint(reconstructionId: string, checkpointId: string): Promise<void> {
  const response = await fetch(`/api/reconstructions/${reconstructionId}/checkpoints/${checkpointId}/restore`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}"
  });
  if (!response.ok) throw new Error("Could not restore checkpoint");
}

export async function validateReconstruction(reconstructionId: string): Promise<ValidationRun> {
  const response = await fetch(`/api/reconstructions/${reconstructionId}/validate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}"
  });
  const data = await response.json() as { validation?: ValidationRun; error?: { message: string } };
  if (!response.ok) throw new Error(data.error?.message ?? "Could not start validation");
  return data.validation!;
}

export async function getValidations(reconstructionId: string): Promise<ValidationRun[]> {
  const response = await fetch(`/api/reconstructions/${reconstructionId}/validations`);
  if (!response.ok) throw new Error("Could not load validation runs");
  return (await response.json() as { validations: ValidationRun[] }).validations;
}

export async function getAiStatus(projectId?: string): Promise<AiProviderStatus> {
  const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
  const response = await fetch(`/api/ai/status${query}`);
  if (!response.ok) throw new Error("Could not load AI status");
  return (await response.json() as { status: AiProviderStatus }).status;
}

export async function getAiTasks(projectId?: string): Promise<AiTask[]> {
  const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
  const response = await fetch(`/api/ai/tasks${query}`);
  if (!response.ok) throw new Error("Could not load AI tasks");
  return (await response.json() as { tasks: AiTask[] }).tasks;
}

export async function createAiTask(input: {
  projectId?: string;
  taskType: "explain" | "diagnose" | "plan";
  prompt: string;
  sharingEnabled: boolean;
}): Promise<AiTask> {
  const response = await fetch("/api/ai/tasks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input)
  });
  const data = await response.json() as { task?: AiTask; error?: { message: string } };
  if (!response.ok) throw new Error(data.error?.message ?? "Could not create AI task");
  return data.task!;
}

export async function getPlatformStatus(): Promise<PlatformStatus> {
  const response = await fetch("/api/status");
  if (!response.ok) throw new Error("Could not load platform status");
  return (await response.json() as { status: PlatformStatus }).status;
}

export async function getHealth(): Promise<{ status: string; database: string; timestamp: string }> {
  const response = await fetch("/api/health");
  if (!response.ok) throw new Error(`Could not check API health (HTTP ${response.status})`);
  return await response.json() as { status: string; database: string; timestamp: string };
}

export async function getNotifications(): Promise<Notification[]> {
  const response = await fetch("/api/notifications");
  if (!response.ok) throw new Error("Could not load notifications");
  return (await response.json() as { notifications: Notification[] }).notifications;
}

export async function markNotificationRead(id: string): Promise<void> {
  await fetch(`/api/notifications/${id}/read`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}"
  });
}

export async function searchProjects(query: string): Promise<Array<{ type: string; id: string; title: string; detail: string }>> {
  const response = await fetch(`/api/search?q=${encodeURIComponent(query)}`);
  if (!response.ok) throw new Error("Could not search");
  return (await response.json() as { results: Array<{ type: string; id: string; title: string; detail: string }> }).results;
}

export async function exportProject(id: string): Promise<unknown> {
  const response = await fetch(`/api/projects/${id}/export`);
  if (!response.ok) throw new Error("Could not export project");
  return await response.json();
}

export async function importProject(payload: unknown): Promise<Project> {
  const response = await fetch("/api/projects/import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await response.json() as { project?: Project; error?: { message: string } };
  if (!response.ok) throw new Error(data.error?.message ?? "Could not import project");
  return data.project!;
}

export async function getLocalAuth(): Promise<LocalAuthStatus> {
  const response = await fetch("/api/platform/auth");
  if (!response.ok) throw new Error("Could not load local auth status");
  return (await response.json() as { auth: LocalAuthStatus }).auth;
}

export async function getGitStatus(reconstructionId: string): Promise<{ initialized: boolean; output: string; remoteConfigured: boolean }> {
  const response = await fetch(`/api/reconstructions/${reconstructionId}/git/status`);
  if (!response.ok) throw new Error("Could not read Git status");
  return await response.json();
}

export async function initGit(reconstructionId: string): Promise<{ initialized: boolean; output: string; remoteConfigured: boolean }> {
  const response = await fetch(`/api/reconstructions/${reconstructionId}/git/init`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}"
  });
  if (!response.ok) throw new Error("Could not initialize Git");
  return await response.json();
}

export async function getPreview(reconstructionId: string): Promise<{
  available: boolean;
  indexPath: string;
  viewports: Array<{ name: string; width: number; height: number }>;
}> {
  const response = await fetch(`/api/reconstructions/${reconstructionId}/preview`);
  if (!response.ok) throw new Error("Preview is not available");
  return (await response.json() as { preview: { available: boolean; indexPath: string; viewports: Array<{ name: string; width: number; height: number }> } }).preview;
}
