export type ProjectStatus = "draft" | "crawling" | "completed" | "failed";

export interface Project {
  id: string;
  name: string;
  targetUrl: string;
  status: ProjectStatus;
  createdAt: string;
  updatedAt: string;
  latestCrawl?: {
    id: string;
    status: CrawlStatus;
    pagesCrawled: number;
    maxPages: number;
    createdAt: string;
  } | null;
  latestAnalysis?: {
    frameworkNames: string[];
    colorCount: number;
    evidenceCount: number;
  } | null;
}

export interface CreateProjectInput {
  name: string;
  targetUrl: string;
}

export interface ApiError {
  error: {
    code: string;
    message: string;
  };
}

export type CrawlStatus = "pending" | "running" | "completed" | "failed" | "cancelled";

export type CrawlWaitMode = "balanced" | "patient";

export interface CrawlReadinessOptions {
  waitMode: CrawlWaitMode;
  readySelector?: string;
  loadingSelector?: string;
}

export interface CrawlRun {
  id: string;
  projectId: string;
  status: CrawlStatus;
  maxPages: number;
  maxDepth: number;
  startedAt: string | null;
  completedAt: string | null;
  error: string | null;
  pagesCrawled: number;
  createdAt: string;
}

export interface CrawledPage {
  id: string;
  runId: string;
  url: string;
  title: string;
  statusCode: number | null;
  crawlError: string | null;
  inaccessibleStylesheets: string[];
  discoveryLimitsReached: string[];
  interactionDiscoveryRan: boolean;
  interactionCount: number;
  depth: number;
  htmlBytes: number;
  screenshotPath: string | null;
  crawledAt: string;
  domSnapshotPath: string | null;
  stylesheetUrls: string[];
  scriptUrls: string[];
  assetUrls: string[];
  extractedCss: string[];
  downloadedAssets: number;
}

export type AssetCategory = "image" | "font" | "stylesheet" | "script" | "media" | "data" | "model" | "document" | "other" | "unknown";
export type AssetDownloadStatus = "pending" | "downloaded" | "failed" | "skipped" | "blocked";

export interface CrawlAsset {
  id: string;
  projectId: string;
  runId: string;
  url: string;
  canonicalUrl: string;
  finalUrl: string | null;
  filename: string | null;
  extension: string | null;
  category: AssetCategory;
  mimeType: string | null;
  httpStatus: number | null;
  contentEncoding: string | null;
  requestMethod: string | null;
  resourceType: string | null;
  initiatorType: string | null;
  referrerUrl: string | null;
  browserStatus: number | null;
  browserMimeType: string | null;
  browserContentLength: number | null;
  browserError: string | null;
  captureSource: "browser" | "direct" | "existing" | null;
  sizeBytes: number | null;
  width: number | null;
  height: number | null;
  sourcePages: string[];
  sourceStylesheets: string[];
  originalReferences: string[];
  discoveryMethods: string[];
  referenceCount: number;
  discoveredAt: string;
  lastAttemptedAt: string | null;
  downloadedAt: string | null;
  retryCount: number;
  downloadStatus: AssetDownloadStatus;
  archivePath: string | null;
  storagePath: string | null;
  sha256: string | null;
  duplicateOfId: string | null;
  errorMessage: string | null;
}

export interface CrawlAssetReport {
  discoveredAssets: number;
  downloadedAssets: number;
  failedAssets: number;
  skippedAssets: number;
  blockedAssets: number;
  pendingAssets: number;
  duplicateReferences: number;
  duplicateContentAssets: number;
  unknownTypeAssets: number;
  assetsWithUnavailableMetadata: number;
  totalDownloadedBytes: number;
  byCategory: Record<AssetCategory, number>;
}

export interface CrawlStructureFile {
  path: string;
  name: string;
  kind: "page" | "asset" | "screenshot";
  mimeType: string;
  sizeBytes: number;
  sourceUrl: string;
  pageId?: string;
  assetId?: string;
  downloadStatus?: AssetDownloadStatus;
}

export interface CrawlStructureResponse {
  runId: string;
  files: CrawlStructureFile[];
  pages: Array<{ id: string; url: string; title: string; depth: number }>;
  pagination: { offset: number; limit: number; total: number };
  fileCount: number;
  totalBytes: number;
}

export type CrawlAssetSummary = Omit<CrawlAsset, "archivePath" | "storagePath">;

export type CrawlAssetSortField = "discoveredAt" | "filename" | "category" | "status" | "sizeBytes" | "mimeType";
export type SortDirection = "asc" | "desc";

export interface CrawlAssetFilters {
  category?: AssetCategory;
  status?: AssetDownloadStatus;
  mime?: string;
  sourcePage?: string;
  sortBy?: CrawlAssetSortField;
  sortDir?: SortDirection;
  limit?: number;
  offset?: number;
}

export interface CrawlAssetListResult {
  assets: CrawlAssetSummary[];
  report: CrawlAssetReport;
  pagination: {
    limit: number;
    offset: number;
    total: number;
  };
}

export interface EvidenceRecord {
  id: string;
  reportId: string;
  kind: "observed" | "inferred";
  category: string;
  subject: string;
  detail: string;
  source: string;
  confidence: number;
  createdAt: string;
}

export interface AnalysisReport {
  id: string;
  runId: string;
  status: "completed";
  frameworkDetections: Array<{
    name: string;
    confidence: number;
    evidence: string[];
  }>;
  designTokens: {
    colors: string[];
    fonts: string[];
    fontSizes: string[];
    spacing: string[];
  };
  componentSummary: Array<{
    kind: string;
    count: number;
  }>;
  layoutSummary: {
    flexContainers: number;
    gridContainers: number;
  };
  createdAt: string;
  evidence: EvidenceRecord[];
}

export type ReconstructionStatus = "pending" | "building" | "completed" | "failed";

export interface ReconstructionRun {
  id: string;
  runId: string;
  status: ReconstructionStatus;
  framework: "react-vite";
  outputPath: string | null;
  buildOutput: string | null;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface StudioFile {
  path: string;
  size: number;
}

export interface StudioCheckpoint {
  id: string;
  reconstructionId: string;
  label: string;
  createdAt: string;
}

export type ValidationStatus = "pending" | "running" | "completed" | "failed";

export interface ValidationIssue {
  severity: "error" | "warning" | "info";
  category: "build" | "html" | "source" | "asset";
  message: string;
  evidence: string;
  suggestion: string;
}

export interface ValidationRun {
  id: string;
  reconstructionId: string;
  status: ValidationStatus;
  score: number;
  issues: ValidationIssue[];
  buildOutput: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface AiProviderStatus {
  configured: boolean;
  provider: "disabled" | "openai-compatible";
  model: string | null;
  sharingEnabled: boolean;
  budgetTokens: number;
  usageTokens: number;
}

export type AiTaskStatus = "pending" | "completed" | "failed";

export interface AiTask {
  id: string;
  projectId: string | null;
  taskType: "explain" | "diagnose" | "plan";
  status: AiTaskStatus;
  promptSummary: string;
  response: string | null;
  inputTokens: number;
  outputTokens: number;
  createdAt: string;
  completedAt: string | null;
  error: string | null;
}

export interface Notification {
  id: string;
  type: "info" | "success" | "warning";
  title: string;
  message: string;
  createdAt: string;
  read: boolean;
}

export interface PlatformStatus {
  projects: number;
  crawlRuns: number;
  reconstructionRuns: number;
  validationRuns: number;
  aiTasks: number;
  unreadNotifications: number;
}

export interface LocalAuthStatus {
  mode: "local-no-auth";
  authenticated: true;
  user: string;
  roles: string[];
  capabilities: string[];
  externalAuthentication: false;
  rbac: false;
}

export function crawlArchiveFilename(targetUrl: string): string {
  const hostname = new URL(targetUrl).hostname.toLowerCase().replace(/^www\./, "");
  const label = hostname.startsWith("[") && hostname.endsWith("]")
    ? `ipv6-${hostname.slice(1, -1).replace(/:/g, "-")}`
    : /^\d+(?:\.\d+){3}$/.test(hostname)
      ? hostname
      : hostname.split(".")[0] ?? "";
  const safeLabel = label.replace(/[^a-z0-9.-]/g, "-").replace(/^[.-]+|[.-]+$/g, "");
  if (!safeLabel) throw new Error("INVALID_CRAWL_TARGET_HOST");
  return `${/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(safeLabel) ? `site-${safeLabel}` : safeLabel}.zip`;
}
