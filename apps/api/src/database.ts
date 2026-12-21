import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AiTask, AnalysisReport, AssetCategory, AssetDownloadStatus, CreateProjectInput, CrawlAsset, CrawlAssetFilters, CrawlAssetReport, CrawledPage, CrawlRun, EvidenceRecord, Notification, PlatformStatus, Project, ReconstructionRun, ValidationRun } from "@extractor/shared";
import { randomUUID } from "node:crypto";

export class Database {
  private readonly db: DatabaseSync;

  constructor(databasePath: string) {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    this.db = new DatabaseSync(databasePath);
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        target_url TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('draft', 'crawling', 'completed', 'failed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_projects_updated_at ON projects(updated_at DESC);
      CREATE TABLE IF NOT EXISTS crawl_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
        max_pages INTEGER NOT NULL,
        max_depth INTEGER NOT NULL,
        started_at TEXT,
        completed_at TEXT,
        error TEXT,
        pages_crawled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS crawled_pages (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        status_code INTEGER,
        crawl_error TEXT,
        inaccessible_stylesheets TEXT NOT NULL DEFAULT '[]',
        discovery_limits_reached TEXT NOT NULL DEFAULT '[]',
        interaction_discovery_ran INTEGER NOT NULL DEFAULT 0,
        interaction_count INTEGER NOT NULL DEFAULT 0,
        depth INTEGER NOT NULL,
        html_bytes INTEGER NOT NULL,
        screenshot_path TEXT,
        dom_snapshot_path TEXT,
        stylesheet_urls TEXT NOT NULL DEFAULT '[]',
        script_urls TEXT NOT NULL DEFAULT '[]',
        asset_urls TEXT NOT NULL DEFAULT '[]',
        extracted_css TEXT NOT NULL DEFAULT '[]',
        downloaded_assets INTEGER NOT NULL DEFAULT 0,
        crawled_at TEXT NOT NULL,
        FOREIGN KEY(run_id) REFERENCES crawl_runs(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_crawl_runs_project ON crawl_runs(project_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_crawled_pages_run ON crawled_pages(run_id);
      CREATE TABLE IF NOT EXISTS crawl_assets (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        url TEXT NOT NULL,
        canonical_url TEXT NOT NULL,
        final_url TEXT,
        filename TEXT,
        extension TEXT,
        category TEXT NOT NULL,
        mime_type TEXT,
        http_status INTEGER,
        content_encoding TEXT,
        request_method TEXT,
        resource_type TEXT,
        initiator_type TEXT,
        referrer_url TEXT,
        browser_status INTEGER,
        browser_mime_type TEXT,
        browser_content_length INTEGER,
        browser_error TEXT,
        source_stylesheets TEXT NOT NULL DEFAULT '[]',
        original_references TEXT NOT NULL DEFAULT '[]',
        size_bytes INTEGER,
        width INTEGER,
        height INTEGER,
        source_pages TEXT NOT NULL DEFAULT '[]',
        discovery_methods TEXT NOT NULL DEFAULT '[]',
        reference_count INTEGER NOT NULL DEFAULT 1,
        discovered_at TEXT NOT NULL,
        last_attempted_at TEXT,
        downloaded_at TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        download_status TEXT NOT NULL CHECK(download_status IN ('pending', 'downloaded', 'failed', 'skipped', 'blocked')),
        archive_path TEXT,
        storage_path TEXT,
        sha256 TEXT,
        duplicate_of_id TEXT,
        error_message TEXT,
        UNIQUE(run_id, canonical_url),
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY(run_id) REFERENCES crawl_runs(id) ON DELETE CASCADE,
        FOREIGN KEY(duplicate_of_id) REFERENCES crawl_assets(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS idx_crawl_assets_project_status ON crawl_assets(project_id, download_status);
      CREATE INDEX IF NOT EXISTS idx_crawl_assets_run_status ON crawl_assets(run_id, download_status);
      CREATE INDEX IF NOT EXISTS idx_crawl_assets_run_category ON crawl_assets(run_id, category);
      CREATE INDEX IF NOT EXISTS idx_crawl_assets_run_hash ON crawl_assets(run_id, sha256);
      CREATE TABLE IF NOT EXISTS analysis_reports (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        report_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY(run_id) REFERENCES crawl_runs(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS evidence_records (
        id TEXT PRIMARY KEY,
        report_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('observed', 'inferred')),
        category TEXT NOT NULL,
        subject TEXT NOT NULL,
        detail TEXT NOT NULL,
        source TEXT NOT NULL,
        confidence REAL NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY(report_id) REFERENCES analysis_reports(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_analysis_reports_run ON analysis_reports(run_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS reconstruction_runs (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'building', 'completed', 'failed')),
        framework TEXT NOT NULL,
        output_path TEXT,
        build_output TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT,
        FOREIGN KEY(run_id) REFERENCES crawl_runs(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_reconstruction_runs_run ON reconstruction_runs(run_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS validation_runs (
        id TEXT PRIMARY KEY,
        reconstruction_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'running', 'completed', 'failed')),
        score INTEGER NOT NULL,
        report_json TEXT NOT NULL,
        build_output TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT,
        FOREIGN KEY(reconstruction_id) REFERENCES reconstruction_runs(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_validation_runs_reconstruction ON validation_runs(reconstruction_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS ai_tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        task_type TEXT NOT NULL CHECK(task_type IN ('explain', 'diagnose', 'plan')),
        status TEXT NOT NULL CHECK(status IN ('pending', 'completed', 'failed')),
        prompt_summary TEXT NOT NULL,
        response TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        completed_at TEXT,
        error TEXT,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_tasks_project ON ai_tasks(project_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL CHECK(type IN ('info', 'success', 'warning')),
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL,
        read INTEGER NOT NULL DEFAULT 0
      );
    `);
    this.ensureCrawledPageColumns();
    this.ensureCrawlAssetColumns();
  }

  private ensureCrawledPageColumns(): void {
    const columns = this.db.prepare("PRAGMA table_info(crawled_pages)").all()
      .map((row) => String(row.name));
    const additions: Record<string, string> = {
      dom_snapshot_path: "TEXT",
      stylesheet_urls: "TEXT NOT NULL DEFAULT '[]'",
      script_urls: "TEXT NOT NULL DEFAULT '[]'",
      asset_urls: "TEXT NOT NULL DEFAULT '[]'",
      extracted_css: "TEXT NOT NULL DEFAULT '[]'",
      downloaded_assets: "INTEGER NOT NULL DEFAULT 0",
      crawl_error: "TEXT",
      inaccessible_stylesheets: "TEXT NOT NULL DEFAULT '[]'",
      discovery_limits_reached: "TEXT NOT NULL DEFAULT '[]'",
      interaction_discovery_ran: "INTEGER NOT NULL DEFAULT 0",
      interaction_count: "INTEGER NOT NULL DEFAULT 0"
    };
    for (const [name, definition] of Object.entries(additions)) {
      if (!columns.includes(name)) {
        this.db.exec(`ALTER TABLE crawled_pages ADD COLUMN ${name} ${definition}`);
      }
    }
  }

  private ensureCrawlAssetColumns(): void {
    const columns = this.db.prepare("PRAGMA table_info(crawl_assets)").all()
      .map((row) => String(row.name));
    const additions: Record<string, string> = {
      request_method: "TEXT",
      resource_type: "TEXT",
      initiator_type: "TEXT",
      referrer_url: "TEXT",
      browser_status: "INTEGER",
      browser_mime_type: "TEXT",
      browser_content_length: "INTEGER",
      browser_error: "TEXT",
      capture_source: "TEXT",
      downloaded_at: "TEXT",
      source_stylesheets: "TEXT NOT NULL DEFAULT '[]'",
      original_references: "TEXT NOT NULL DEFAULT '[]'"
    };
    for (const [name, definition] of Object.entries(additions)) {
      if (!columns.includes(name)) {
        this.db.exec(`ALTER TABLE crawl_assets ADD COLUMN ${name} ${definition}`);
      }
    }
  }

  close(): void {
    this.db.close();
  }

  listProjects(): Project[] {
    const rows = this.db.prepare(
      "SELECT id, name, target_url, status, created_at, updated_at FROM projects ORDER BY updated_at DESC"
    ).all();
    return rows.map((row) => this.toProject(row));
  }

  listProjectsWithSummary(): Project[] {
    const projects = this.listProjects();
    return projects.map((project) => {
      const latestRunRow = this.db.prepare(
        "SELECT id, status, pages_crawled, max_pages, created_at FROM crawl_runs WHERE project_id = ? ORDER BY created_at DESC LIMIT 1"
      ).get(project.id);
      const latestCrawl = latestRunRow
        ? {
            id: String(latestRunRow.id),
            status: String(latestRunRow.status) as CrawlRun["status"],
            pagesCrawled: Number(latestRunRow.pages_crawled),
            maxPages: Number(latestRunRow.max_pages),
            createdAt: String(latestRunRow.created_at)
          }
        : null;
      let latestAnalysis: Project["latestAnalysis"] = null;
      if (latestCrawl) {
        const reportRow = this.db.prepare(
          "SELECT id, report_json FROM analysis_reports WHERE run_id = ? ORDER BY created_at DESC LIMIT 1"
        ).get(latestCrawl.id);
        if (reportRow) {
          const report = JSON.parse(String(reportRow.report_json)) as AnalysisReport;
          const evidenceCountRow = this.db.prepare(
            "SELECT COUNT(*) AS count FROM evidence_records WHERE report_id = ?"
          ).get(String(reportRow.id));
          latestAnalysis = {
            frameworkNames: report.frameworkDetections.map((item) => item.name),
            colorCount: report.designTokens.colors.length,
            evidenceCount: Number(evidenceCountRow?.count ?? 0)
          };
        }
      }
      return { ...project, latestCrawl, latestAnalysis };
    });
  }

  getProject(id: string): Project | undefined {
    const row = this.db.prepare(
      "SELECT id, name, target_url, status, created_at, updated_at FROM projects WHERE id = ?"
    ).get(id);
    return row ? this.toProject(row) : undefined;
  }

  createProject(input: CreateProjectInput): Project {
    const now = new Date().toISOString();
    const project: Project = {
      id: randomUUID(),
      name: input.name,
      targetUrl: input.targetUrl,
      status: "draft",
      createdAt: now,
      updatedAt: now
    };
    this.db.prepare(
      "INSERT INTO projects (id, name, target_url, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(project.id, project.name, project.targetUrl, project.status, project.createdAt, project.updatedAt);
    return project;
  }

  deleteProject(id: string): boolean {
    const result = this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    return result.changes > 0;
  }

  createCrawlRun(projectId: string, maxPages: number, maxDepth: number): CrawlRun {
    const now = new Date().toISOString();
    const run: CrawlRun = {
      id: randomUUID(),
      projectId,
      status: "pending",
      maxPages,
      maxDepth,
      startedAt: null,
      completedAt: null,
      error: null,
      pagesCrawled: 0,
      createdAt: now
    };
    this.db.prepare(
      "INSERT INTO crawl_runs (id, project_id, status, max_pages, max_depth, started_at, completed_at, error, pages_crawled, created_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, 0, ?)"
    ).run(run.id, run.projectId, run.status, run.maxPages, run.maxDepth, run.createdAt);
    this.db.prepare("UPDATE projects SET status = 'crawling', updated_at = ? WHERE id = ?").run(now, projectId);
    return run;
  }

  updateCrawlRun(id: string, values: Partial<Pick<CrawlRun, "status" | "startedAt" | "completedAt" | "error" | "pagesCrawled">>): CrawlRun | undefined {
    const existing = this.getCrawlRun(id);
    if (!existing) return undefined;
    const next = { ...existing, ...values };
    this.db.prepare(
      "UPDATE crawl_runs SET status = ?, started_at = ?, completed_at = ?, error = ?, pages_crawled = ? WHERE id = ?"
    ).run(next.status, next.startedAt, next.completedAt, next.error, next.pagesCrawled, id);
    if (next.status === "completed" || next.status === "failed" || next.status === "cancelled") {
      const projectStatus = next.status === "completed" ? "completed" : next.status === "failed" ? "failed" : "draft";
      this.db.prepare("UPDATE projects SET status = ?, updated_at = ? WHERE id = ?").run(projectStatus, new Date().toISOString(), next.projectId);
    }
    return next;
  }

  getCrawlRun(id: string): CrawlRun | undefined {
    const row = this.db.prepare(
      "SELECT id, project_id, status, max_pages, max_depth, started_at, completed_at, error, pages_crawled, created_at FROM crawl_runs WHERE id = ?"
    ).get(id);
    return row ? this.toCrawlRun(row) : undefined;
  }

  listCrawlRuns(projectId: string): CrawlRun[] {
    const rows = this.db.prepare(
      "SELECT id, project_id, status, max_pages, max_depth, started_at, completed_at, error, pages_crawled, created_at FROM crawl_runs WHERE project_id = ? ORDER BY created_at DESC"
    ).all(projectId);
    return rows.map((row) => this.toCrawlRun(row));
  }

  addCrawledPage(page: Omit<CrawledPage, "id">): CrawledPage {
    const result: CrawledPage = { id: randomUUID(), ...page };
    this.db.prepare(
      "INSERT INTO crawled_pages (id, run_id, url, title, status_code, crawl_error, inaccessible_stylesheets, discovery_limits_reached, interaction_discovery_ran, interaction_count, depth, html_bytes, screenshot_path, dom_snapshot_path, stylesheet_urls, script_urls, asset_urls, extracted_css, downloaded_assets, crawled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      result.id, result.runId, result.url, result.title, result.statusCode, result.crawlError,
      JSON.stringify(result.inaccessibleStylesheets), JSON.stringify(result.discoveryLimitsReached),
      result.interactionDiscoveryRan ? 1 : 0, result.interactionCount, result.depth, result.htmlBytes,
      result.screenshotPath, result.domSnapshotPath,
      JSON.stringify(result.stylesheetUrls), JSON.stringify(result.scriptUrls),
      JSON.stringify(result.assetUrls), JSON.stringify(result.extractedCss),
      result.downloadedAssets, result.crawledAt
    );
    return result;
  }

  listCrawledPages(runId: string): CrawledPage[] {
    const rows = this.db.prepare(
      "SELECT id, run_id, url, title, status_code, crawl_error, inaccessible_stylesheets, discovery_limits_reached, interaction_discovery_ran, interaction_count, depth, html_bytes, screenshot_path, dom_snapshot_path, stylesheet_urls, script_urls, asset_urls, extracted_css, downloaded_assets, crawled_at FROM crawled_pages WHERE run_id = ? ORDER BY crawled_at, rowid"
    ).all(runId);
    return rows.map((row) => ({
      id: String(row.id),
      runId: String(row.run_id),
      url: String(row.url),
      title: String(row.title),
      statusCode: row.status_code == null ? null : Number(row.status_code),
      crawlError: row.crawl_error == null ? null : String(row.crawl_error),
      inaccessibleStylesheets: this.parseJsonArray(row.inaccessible_stylesheets),
      discoveryLimitsReached: this.parseJsonArray(row.discovery_limits_reached),
      interactionDiscoveryRan: Number(row.interaction_discovery_ran) === 1,
      interactionCount: Number(row.interaction_count ?? 0),
      depth: Number(row.depth),
      htmlBytes: Number(row.html_bytes),
      screenshotPath: row.screenshot_path == null ? null : String(row.screenshot_path),
      domSnapshotPath: row.dom_snapshot_path == null ? null : String(row.dom_snapshot_path),
      stylesheetUrls: this.parseJsonArray(row.stylesheet_urls),
      scriptUrls: this.parseJsonArray(row.script_urls),
      assetUrls: this.parseJsonArray(row.asset_urls),
      extractedCss: this.parseJsonArray(row.extracted_css),
      downloadedAssets: Number(row.downloaded_assets ?? 0),
      crawledAt: String(row.crawled_at)
    }));
  }

  registerCrawlAsset(input: {
    projectId: string;
    runId: string;
    url: string;
    canonicalUrl: string;
    category: CrawlAsset["category"];
    filename: string | null;
    extension: string | null;
    sourcePage: string;
    discoveryMethod: string;
    sourceStylesheets?: string[];
    originalReferences?: string[];
  }): CrawlAsset {
    const { sourcePage, discoveryMethod, ...recordInput } = input;
    const existing = this.getCrawlAssetByCanonicalUrl(input.runId, input.canonicalUrl);
    if (existing) {
      const sourcePages = [...new Set([...existing.sourcePages, sourcePage])];
      const discoveryMethods = [...new Set([...existing.discoveryMethods, discoveryMethod])];
      const sourceStylesheets = [...new Set([...existing.sourceStylesheets, ...(input.sourceStylesheets ?? [])])];
      const originalReferences = [...new Set([...existing.originalReferences, ...(input.originalReferences ?? [])])];
      const updated = {
        ...existing,
        sourcePages,
        discoveryMethods,
        sourceStylesheets,
        originalReferences,
        referenceCount: existing.referenceCount + 1
      };
      this.db.prepare(
        "UPDATE crawl_assets SET source_pages = ?, discovery_methods = ?, source_stylesheets = ?, original_references = ?, reference_count = ? WHERE id = ?"
      ).run(JSON.stringify(sourcePages), JSON.stringify(discoveryMethods), JSON.stringify(sourceStylesheets),
        JSON.stringify(originalReferences), updated.referenceCount, existing.id);
      return updated;
    }

    const asset: CrawlAsset = {
      id: randomUUID(),
      ...recordInput,
      sourcePages: [sourcePage],
      discoveryMethods: [discoveryMethod],
      sourceStylesheets: input.sourceStylesheets ?? [],
      originalReferences: input.originalReferences ?? [],
      referenceCount: 1,
      finalUrl: null,
      mimeType: null,
      httpStatus: null,
      contentEncoding: null,
      requestMethod: null,
      resourceType: null,
      initiatorType: null,
      referrerUrl: null,
      browserStatus: null,
      browserMimeType: null,
      browserContentLength: null,
      browserError: null,
      captureSource: null,
      sizeBytes: null,
      width: null,
      height: null,
      discoveredAt: new Date().toISOString(),
      lastAttemptedAt: null,
      downloadedAt: null,
      retryCount: 0,
      downloadStatus: "pending",
      archivePath: null,
      storagePath: null,
      sha256: null,
      duplicateOfId: null,
      errorMessage: null
    };
    this.db.prepare(
      "INSERT INTO crawl_assets (id, project_id, run_id, url, canonical_url, final_url, filename, extension, category, mime_type, http_status, content_encoding, size_bytes, width, height, source_pages, discovery_methods, source_stylesheets, original_references, reference_count, discovered_at, last_attempted_at, retry_count, download_status, archive_path, storage_path, sha256, duplicate_of_id, error_message, browser_error, downloaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      asset.id, asset.projectId, asset.runId, asset.url, asset.canonicalUrl, asset.finalUrl, asset.filename,
      asset.extension, asset.category, asset.mimeType, asset.httpStatus, asset.contentEncoding, asset.sizeBytes,
      asset.width, asset.height, JSON.stringify(asset.sourcePages), JSON.stringify(asset.discoveryMethods),
      JSON.stringify(asset.sourceStylesheets), JSON.stringify(asset.originalReferences), asset.referenceCount,
      asset.discoveredAt, asset.lastAttemptedAt, asset.retryCount, asset.downloadStatus,
      asset.archivePath, asset.storagePath, asset.sha256, asset.duplicateOfId, asset.errorMessage,
      asset.browserError, asset.downloadedAt
    );
    return asset;
  }

  getCrawlAsset(id: string): CrawlAsset | undefined {
    const row = this.db.prepare("SELECT * FROM crawl_assets WHERE id = ?").get(id);
    return row ? this.toCrawlAsset(row) : undefined;
  }

  getCrawlAssetByCanonicalUrl(runId: string, canonicalUrl: string): CrawlAsset | undefined {
    const row = this.db.prepare(
      "SELECT * FROM crawl_assets WHERE run_id = ? AND (canonical_url = ? OR final_url = ?) ORDER BY CASE WHEN canonical_url = ? THEN 0 ELSE 1 END LIMIT 1"
    ).get(runId, canonicalUrl, canonicalUrl, canonicalUrl);
    return row ? this.toCrawlAsset(row) : undefined;
  }

  getCrawlAssetBySha256(runId: string, sha256: string): CrawlAsset | undefined {
    const row = this.db.prepare(
      "SELECT * FROM crawl_assets WHERE run_id = ? AND sha256 = ? AND download_status = 'downloaded' AND duplicate_of_id IS NULL ORDER BY discovered_at LIMIT 1"
    ).get(runId, sha256);
    return row ? this.toCrawlAsset(row) : undefined;
  }

  updateCrawlAsset(id: string, values: Partial<Pick<CrawlAsset,
    "finalUrl" | "filename" | "extension" | "category" | "mimeType" | "httpStatus" | "contentEncoding" |
    "requestMethod" | "resourceType" | "initiatorType" | "referrerUrl" | "browserStatus" | "browserMimeType" | "browserContentLength" | "browserError" |
    "captureSource" |
    "discoveryMethods" | "sourceStylesheets" | "originalReferences" | "sizeBytes" | "width" | "height" |
    "lastAttemptedAt" | "downloadedAt" | "retryCount" | "downloadStatus" | "archivePath" | "storagePath" | "sha256" | "duplicateOfId" | "errorMessage"
  >>): CrawlAsset | undefined {
    const existing = this.getCrawlAsset(id);
    if (!existing) return undefined;
    const next = { ...existing, ...values };
    this.db.prepare(
      "UPDATE crawl_assets SET final_url = ?, filename = ?, extension = ?, category = ?, mime_type = ?, http_status = ?, content_encoding = ?, request_method = ?, resource_type = ?, initiator_type = ?, referrer_url = ?, browser_status = ?, browser_mime_type = ?, browser_content_length = ?, browser_error = ?, capture_source = ?, discovery_methods = ?, source_stylesheets = ?, original_references = ?, size_bytes = ?, width = ?, height = ?, last_attempted_at = ?, downloaded_at = ?, retry_count = ?, download_status = ?, archive_path = ?, storage_path = ?, sha256 = ?, duplicate_of_id = ?, error_message = ? WHERE id = ?"
    ).run(
      next.finalUrl, next.filename, next.extension, next.category, next.mimeType, next.httpStatus, next.contentEncoding,
      next.requestMethod, next.resourceType, next.initiatorType, next.referrerUrl, next.browserStatus, next.browserMimeType,
      next.browserContentLength, next.browserError, next.captureSource, JSON.stringify(next.discoveryMethods), JSON.stringify(next.sourceStylesheets),
      JSON.stringify(next.originalReferences), next.sizeBytes, next.width, next.height,
      next.lastAttemptedAt, next.downloadedAt, next.retryCount, next.downloadStatus,
      next.archivePath, next.storagePath, next.sha256, next.duplicateOfId, next.errorMessage, id
    );
    return next;
  }

  getCrawlAssetById(runId: string, assetId: string): CrawlAsset | undefined {
    const row = this.db.prepare("SELECT * FROM crawl_assets WHERE run_id = ? AND id = ?").get(runId, assetId);
    return row ? this.toCrawlAsset(row) : undefined;
  }

  listCrawlAssets(runId: string, filters: CrawlAssetFilters = {}): CrawlAsset[] {
    const { where, parameters } = this.crawlAssetWhere(runId, filters);
    const sortColumns: Record<NonNullable<CrawlAssetFilters["sortBy"]>, string> = {
      discoveredAt: "discovered_at",
      filename: "LOWER(COALESCE(filename, url))",
      category: "category",
      status: "download_status",
      sizeBytes: "COALESCE(size_bytes, -1)",
      mimeType: "LOWER(COALESCE(mime_type, ''))"
    };
    const sortColumn = filters.sortBy ? sortColumns[filters.sortBy] : "discovered_at";
    const sortDir = filters.sortDir === "desc" ? "DESC" : "ASC";
    let query = `SELECT * FROM crawl_assets WHERE ${where} ORDER BY ${sortColumn} ${sortDir}, rowid ${sortDir}`;
    if (filters.limit !== undefined) {
      query += " LIMIT ? OFFSET ?";
      parameters.push(filters.limit, filters.offset ?? 0);
    } else if (filters.offset !== undefined) {
      query += " LIMIT -1 OFFSET ?";
      parameters.push(filters.offset);
    }
    return this.db.prepare(query).all(...parameters).map((row) => this.toCrawlAsset(row));
  }

  countCrawlAssets(runId: string, filters: Partial<Pick<CrawlAssetFilters, "category" | "status" | "mime" | "sourcePage">> = {}): number {
    const { where, parameters } = this.crawlAssetWhere(runId, filters);
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM crawl_assets WHERE ${where}`).get(...parameters);
    return Number(row?.count ?? 0);
  }

  private crawlAssetWhere(
    runId: string,
    filters: Partial<Pick<CrawlAssetFilters, "category" | "status" | "mime" | "sourcePage">>
  ): { where: string; parameters: Array<string | number> } {
    const clauses = ["run_id = ?"];
    const parameters: Array<string | number> = [runId];
    if (filters.category) {
      clauses.push("category = ?");
      parameters.push(filters.category);
    }
    if (filters.status) {
      clauses.push("download_status = ?");
      parameters.push(filters.status);
    }
    if (filters.mime) {
      clauses.push("LOWER(COALESCE(mime_type, '')) LIKE ?");
      parameters.push(`%${filters.mime.toLowerCase()}%`);
    }
    if (filters.sourcePage) {
      clauses.push("LOWER(source_pages) LIKE ?");
      parameters.push(`%${filters.sourcePage.toLowerCase()}%`);
    }
    return { where: clauses.join(" AND "), parameters };
  }

  getCrawlAssetReport(runId: string): CrawlAssetReport {
    const totals = this.db.prepare(`
      SELECT
        COUNT(*) AS discovered_assets,
        SUM(CASE WHEN download_status = 'downloaded' THEN 1 ELSE 0 END) AS downloaded_assets,
        SUM(CASE WHEN download_status = 'failed' THEN 1 ELSE 0 END) AS failed_assets,
        SUM(CASE WHEN download_status = 'skipped' THEN 1 ELSE 0 END) AS skipped_assets,
        SUM(CASE WHEN download_status = 'blocked' THEN 1 ELSE 0 END) AS blocked_assets,
        SUM(CASE WHEN download_status = 'pending' THEN 1 ELSE 0 END) AS pending_assets,
        SUM(reference_count - 1) AS duplicate_references,
        SUM(CASE WHEN duplicate_of_id IS NOT NULL THEN 1 ELSE 0 END) AS duplicate_content_assets,
        SUM(CASE WHEN category = 'unknown' THEN 1 ELSE 0 END) AS unknown_type_assets,
        SUM(CASE
          WHEN mime_type IS NULL OR size_bytes IS NULL OR
            (category = 'image' AND mime_type != 'image/svg+xml' AND (width IS NULL OR height IS NULL))
          THEN 1 ELSE 0 END
        ) AS assets_with_unavailable_metadata,
        SUM(CASE WHEN download_status = 'downloaded' THEN size_bytes ELSE 0 END) AS total_downloaded_bytes
      FROM crawl_assets WHERE run_id = ?
    `).get(runId);
    const categories = this.db.prepare(
      "SELECT category, COUNT(*) AS count FROM crawl_assets WHERE run_id = ? GROUP BY category"
    ).all(runId);
    const byCategory: CrawlAssetReport["byCategory"] = {
      image: 0, font: 0, stylesheet: 0, script: 0, media: 0, data: 0, model: 0, document: 0, other: 0, unknown: 0
    };
    for (const row of categories) {
      const category = String(row.category) as keyof typeof byCategory;
      if (category in byCategory) byCategory[category] = Number(row.count);
    }
    return {
      discoveredAssets: Number(totals?.discovered_assets ?? 0),
      downloadedAssets: Number(totals?.downloaded_assets ?? 0),
      failedAssets: Number(totals?.failed_assets ?? 0),
      skippedAssets: Number(totals?.skipped_assets ?? 0),
      blockedAssets: Number(totals?.blocked_assets ?? 0),
      pendingAssets: Number(totals?.pending_assets ?? 0),
      duplicateReferences: Number(totals?.duplicate_references ?? 0),
      duplicateContentAssets: Number(totals?.duplicate_content_assets ?? 0),
      unknownTypeAssets: Number(totals?.unknown_type_assets ?? 0),
      assetsWithUnavailableMetadata: Number(totals?.assets_with_unavailable_metadata ?? 0),
      totalDownloadedBytes: Number(totals?.total_downloaded_bytes ?? 0),
      byCategory
    };
  }

  saveAnalysisReport(report: AnalysisReport): AnalysisReport {
    this.db.prepare(
      "INSERT OR REPLACE INTO analysis_reports (id, run_id, report_json, created_at) VALUES (?, ?, ?, ?)"
    ).run(report.id, report.runId, JSON.stringify({ ...report, evidence: [] }), report.createdAt);
    this.db.prepare("DELETE FROM evidence_records WHERE report_id = ?").run(report.id);
    for (const evidence of report.evidence) {
      this.db.prepare(
        "INSERT INTO evidence_records (id, report_id, kind, category, subject, detail, source, confidence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(evidence.id, report.id, evidence.kind, evidence.category, evidence.subject, evidence.detail, evidence.source, evidence.confidence, evidence.createdAt);
    }
    return report;
  }

  getAnalysisReport(runId: string): AnalysisReport | undefined {
    const row = this.db.prepare(
      "SELECT id, run_id, report_json, created_at FROM analysis_reports WHERE run_id = ? ORDER BY created_at DESC LIMIT 1"
    ).get(runId);
    if (!row) return undefined;
    const base = JSON.parse(String(row.report_json)) as Omit<AnalysisReport, "evidence">;
    const evidenceRows = this.db.prepare(
      "SELECT id, report_id, kind, category, subject, detail, source, confidence, created_at FROM evidence_records WHERE report_id = ?"
    ).all(String(row.id));
    const evidence: EvidenceRecord[] = evidenceRows.map((item) => ({
      id: String(item.id),
      reportId: String(item.report_id),
      kind: item.kind as EvidenceRecord["kind"],
      category: String(item.category),
      subject: String(item.subject),
      detail: String(item.detail),
      source: String(item.source),
      confidence: Number(item.confidence),
      createdAt: String(item.created_at)
    }));
    return { ...base, evidence };
  }

  createReconstructionRun(runId: string): ReconstructionRun {
    const now = new Date().toISOString();
    const reconstruction: ReconstructionRun = {
      id: randomUUID(),
      runId,
      status: "pending",
      framework: "react-vite",
      outputPath: null,
      buildOutput: null,
      error: null,
      createdAt: now,
      completedAt: null
    };
    this.db.prepare(
      "INSERT INTO reconstruction_runs (id, run_id, status, framework, output_path, build_output, error, created_at, completed_at) VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, NULL)"
    ).run(reconstruction.id, reconstruction.runId, reconstruction.status, reconstruction.framework, reconstruction.createdAt);
    return reconstruction;
  }

  updateReconstructionRun(id: string, values: Partial<Pick<ReconstructionRun, "status" | "outputPath" | "buildOutput" | "error" | "completedAt">>): ReconstructionRun | undefined {
    const existing = this.getReconstructionRun(id);
    if (!existing) return undefined;
    const next = { ...existing, ...values };
    this.db.prepare(
      "UPDATE reconstruction_runs SET status = ?, output_path = ?, build_output = ?, error = ?, completed_at = ? WHERE id = ?"
    ).run(next.status, next.outputPath, next.buildOutput, next.error, next.completedAt, id);
    return next;
  }

  getReconstructionRun(id: string): ReconstructionRun | undefined {
    const row = this.db.prepare(
      "SELECT id, run_id, status, framework, output_path, build_output, error, created_at, completed_at FROM reconstruction_runs WHERE id = ?"
    ).get(id);
    return row ? this.toReconstructionRun(row) : undefined;
  }

  listReconstructionRuns(runId: string): ReconstructionRun[] {
    const rows = this.db.prepare(
      "SELECT id, run_id, status, framework, output_path, build_output, error, created_at, completed_at FROM reconstruction_runs WHERE run_id = ? ORDER BY created_at DESC"
    ).all(runId);
    return rows.map((row) => this.toReconstructionRun(row));
  }

  createValidationRun(reconstructionId: string): ValidationRun {
    const now = new Date().toISOString();
    const validation: ValidationRun = {
      id: randomUUID(),
      reconstructionId,
      status: "pending",
      score: 0,
      issues: [],
      buildOutput: null,
      createdAt: now,
      completedAt: null
    };
    this.db.prepare(
      "INSERT INTO validation_runs (id, reconstruction_id, status, score, report_json, build_output, created_at, completed_at) VALUES (?, ?, ?, 0, ?, NULL, ?, NULL)"
    ).run(validation.id, reconstructionId, validation.status, JSON.stringify(validation.issues), validation.createdAt);
    return validation;
  }

  updateValidationRun(id: string, values: Partial<Pick<ValidationRun, "status" | "score" | "issues" | "buildOutput" | "completedAt">>): ValidationRun | undefined {
    const existing = this.getValidationRun(id);
    if (!existing) return undefined;
    const next = { ...existing, ...values };
    this.db.prepare(
      "UPDATE validation_runs SET status = ?, score = ?, report_json = ?, build_output = ?, completed_at = ? WHERE id = ?"
    ).run(next.status, next.score, JSON.stringify(next.issues), next.buildOutput, next.completedAt, id);
    return next;
  }

  getValidationRun(id: string): ValidationRun | undefined {
    const row = this.db.prepare(
      "SELECT id, reconstruction_id, status, score, report_json, build_output, created_at, completed_at FROM validation_runs WHERE id = ?"
    ).get(id);
    return row ? this.toValidationRun(row) : undefined;
  }

  listValidationRuns(reconstructionId: string): ValidationRun[] {
    const rows = this.db.prepare(
      "SELECT id, reconstruction_id, status, score, report_json, build_output, created_at, completed_at FROM validation_runs WHERE reconstruction_id = ? ORDER BY created_at DESC"
    ).all(reconstructionId);
    return rows.map((row) => this.toValidationRun(row));
  }

  createAiTask(projectId: string | null, taskType: AiTask["taskType"], promptSummary: string): AiTask {
    const now = new Date().toISOString();
    const task: AiTask = {
      id: randomUUID(),
      projectId,
      taskType,
      status: "pending",
      promptSummary,
      response: null,
      inputTokens: 0,
      outputTokens: 0,
      createdAt: now,
      completedAt: null,
      error: null
    };
    this.db.prepare(
      "INSERT INTO ai_tasks (id, project_id, task_type, status, prompt_summary, response, input_tokens, output_tokens, created_at, completed_at, error) VALUES (?, ?, ?, ?, ?, NULL, 0, 0, ?, NULL, NULL)"
    ).run(task.id, task.projectId, task.taskType, task.status, task.promptSummary, task.createdAt);
    return task;
  }

  updateAiTask(id: string, values: Partial<Pick<AiTask, "status" | "response" | "inputTokens" | "outputTokens" | "completedAt" | "error">>): AiTask | undefined {
    const existing = this.getAiTask(id);
    if (!existing) return undefined;
    const next = { ...existing, ...values };
    this.db.prepare(
      "UPDATE ai_tasks SET status = ?, response = ?, input_tokens = ?, output_tokens = ?, completed_at = ?, error = ? WHERE id = ?"
    ).run(next.status, next.response, next.inputTokens, next.outputTokens, next.completedAt, next.error, id);
    return next;
  }

  getAiTask(id: string): AiTask | undefined {
    const row = this.db.prepare(
      "SELECT id, project_id, task_type, status, prompt_summary, response, input_tokens, output_tokens, created_at, completed_at, error FROM ai_tasks WHERE id = ?"
    ).get(id);
    return row ? this.toAiTask(row) : undefined;
  }

  listAiTasks(projectId?: string): AiTask[] {
    const rows = projectId
      ? this.db.prepare("SELECT id, project_id, task_type, status, prompt_summary, response, input_tokens, output_tokens, created_at, completed_at, error FROM ai_tasks WHERE project_id = ? ORDER BY created_at DESC").all(projectId)
      : this.db.prepare("SELECT id, project_id, task_type, status, prompt_summary, response, input_tokens, output_tokens, created_at, completed_at, error FROM ai_tasks ORDER BY created_at DESC").all();
    return rows.map((row) => this.toAiTask(row));
  }

  getAiUsage(projectId?: string): number {
    const row = projectId
      ? this.db.prepare("SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS total FROM ai_tasks WHERE project_id = ?").get(projectId)
      : this.db.prepare("SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS total FROM ai_tasks").get();
    return Number(row?.total ?? 0);
  }

  private toProject(row: Record<string, unknown>): Project {
    return {
      id: String(row.id),
      name: String(row.name),
      targetUrl: String(row.target_url),
      status: row.status as Project["status"],
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }

  private toCrawlAsset(row: Record<string, unknown>): CrawlAsset {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      runId: String(row.run_id),
      url: String(row.url),
      canonicalUrl: String(row.canonical_url),
      finalUrl: row.final_url == null ? null : String(row.final_url),
      filename: row.filename == null ? null : String(row.filename),
      extension: row.extension == null ? null : String(row.extension),
      category: row.category as CrawlAsset["category"],
      mimeType: row.mime_type == null ? null : String(row.mime_type),
      httpStatus: row.http_status == null ? null : Number(row.http_status),
      contentEncoding: row.content_encoding == null ? null : String(row.content_encoding),
      requestMethod: row.request_method == null ? null : String(row.request_method),
      resourceType: row.resource_type == null ? null : String(row.resource_type),
      initiatorType: row.initiator_type == null ? null : String(row.initiator_type),
      referrerUrl: row.referrer_url == null ? null : String(row.referrer_url),
      browserStatus: row.browser_status == null ? null : Number(row.browser_status),
      browserMimeType: row.browser_mime_type == null ? null : String(row.browser_mime_type),
      browserContentLength: row.browser_content_length == null ? null : Number(row.browser_content_length),
      browserError: row.browser_error == null ? null : String(row.browser_error),
      captureSource: row.capture_source == null ? null : row.capture_source as CrawlAsset["captureSource"],
      sizeBytes: row.size_bytes == null ? null : Number(row.size_bytes),
      width: row.width == null ? null : Number(row.width),
      height: row.height == null ? null : Number(row.height),
      sourcePages: this.parseJsonArray(row.source_pages),
      discoveryMethods: this.parseJsonArray(row.discovery_methods),
      sourceStylesheets: this.parseJsonArray(row.source_stylesheets),
      originalReferences: this.parseJsonArray(row.original_references),
      referenceCount: Number(row.reference_count),
      discoveredAt: String(row.discovered_at),
      lastAttemptedAt: row.last_attempted_at == null ? null : String(row.last_attempted_at),
      downloadedAt: row.downloaded_at == null ? null : String(row.downloaded_at),
      retryCount: Number(row.retry_count),
      downloadStatus: row.download_status as CrawlAsset["downloadStatus"],
      archivePath: row.archive_path == null ? null : String(row.archive_path),
      storagePath: row.storage_path == null ? null : String(row.storage_path),
      sha256: row.sha256 == null ? null : String(row.sha256),
      duplicateOfId: row.duplicate_of_id == null ? null : String(row.duplicate_of_id),
      errorMessage: row.error_message == null ? null : String(row.error_message)
    };
  }

  private toCrawlRun(row: Record<string, unknown>): CrawlRun {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      status: row.status as CrawlRun["status"],
      maxPages: Number(row.max_pages),
      maxDepth: Number(row.max_depth),
      startedAt: row.started_at == null ? null : String(row.started_at),
      completedAt: row.completed_at == null ? null : String(row.completed_at),
      error: row.error == null ? null : String(row.error),
      pagesCrawled: Number(row.pages_crawled),
      createdAt: String(row.created_at)
    };
  }

  private parseJsonArray(value: unknown): string[] {
    if (typeof value !== "string") return [];
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
    } catch {
      return [];
    }
  }

  private toValidationRun(row: Record<string, unknown>): ValidationRun {
    let issues: ValidationRun["issues"] = [];
    try {
      const parsed = JSON.parse(String(row.report_json));
      if (Array.isArray(parsed)) issues = parsed;
    } catch {
      issues = [];
    }
    return {
      id: String(row.id),
      reconstructionId: String(row.reconstruction_id),
      status: row.status as ValidationRun["status"],
      score: Number(row.score),
      issues,
      buildOutput: row.build_output == null ? null : String(row.build_output),
      createdAt: String(row.created_at),
      completedAt: row.completed_at == null ? null : String(row.completed_at)
    };
  }

  private toAiTask(row: Record<string, unknown>): AiTask {
    return {
      id: String(row.id),
      projectId: row.project_id == null ? null : String(row.project_id),
      taskType: row.task_type as AiTask["taskType"],
      status: row.status as AiTask["status"],
      promptSummary: String(row.prompt_summary),
      response: row.response == null ? null : String(row.response),
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      createdAt: String(row.created_at),
      completedAt: row.completed_at == null ? null : String(row.completed_at),
      error: row.error == null ? null : String(row.error)
    };
  }

  addNotification(type: Notification["type"], title: string, message: string): Notification {
    const notification: Notification = {
      id: randomUUID(),
      type,
      title,
      message,
      createdAt: new Date().toISOString(),
      read: false
    };
    this.db.prepare(
      "INSERT INTO notifications (id, type, title, message, created_at, read) VALUES (?, ?, ?, ?, ?, 0)"
    ).run(notification.id, notification.type, notification.title, notification.message, notification.createdAt);
    return notification;
  }

  listNotifications(): Notification[] {
    const rows = this.db.prepare(
      "SELECT id, type, title, message, created_at, read FROM notifications ORDER BY created_at DESC"
    ).all();
    return rows.map((row) => ({
      id: String(row.id),
      type: row.type as Notification["type"],
      title: String(row.title),
      message: String(row.message),
      createdAt: String(row.created_at),
      read: Number(row.read) === 1
    }));
  }

  markNotificationRead(id: string): boolean {
    const result = this.db.prepare("UPDATE notifications SET read = 1 WHERE id = ?").run(id);
    return result.changes > 0;
  }

  getPlatformStatus(): PlatformStatus {
    const counts = (table: string) => Number(this.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count ?? 0);
    const unreadNotifications = Number(this.db.prepare("SELECT COUNT(*) AS count FROM notifications WHERE read = 0").get()?.count ?? 0);
    return {
      projects: counts("projects"),
      crawlRuns: counts("crawl_runs"),
      reconstructionRuns: counts("reconstruction_runs"),
      validationRuns: counts("validation_runs"),
      aiTasks: counts("ai_tasks"),
      unreadNotifications
    };
  }

  private toReconstructionRun(row: Record<string, unknown>): ReconstructionRun {
    return {
      id: String(row.id),
      runId: String(row.run_id),
      status: row.status as ReconstructionRun["status"],
      framework: "react-vite",
      outputPath: row.output_path == null ? null : String(row.output_path),
      buildOutput: row.build_output == null ? null : String(row.build_output),
      error: row.error == null ? null : String(row.error),
      createdAt: String(row.created_at),
      completedAt: row.completed_at == null ? null : String(row.completed_at)
    };
  }
}
