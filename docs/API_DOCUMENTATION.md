# API Documentation

The local Fastify API defaults to `http://127.0.0.1:8787`. It has no authentication; keep it on a trusted local machine. The default CORS origin is `http://localhost:5173`. Request/response types are shared in `packages/shared`; this document summarizes implemented routes rather than promising unsupported behavior.

Errors use a JSON envelope:

```json
{ "error": { "code": "ERROR_CODE", "message": "Human-readable message" } }
```

## Health and platform

- `GET /api/health` — API and database health.
- `GET /api/status` — persisted platform status.
- `GET /api/platform/auth` — reports the local platform's auth capability/status; it does not implement user authentication.
- `GET /api/notifications` — notifications.
- `POST /api/notifications/:id/read` — mark a notification as read.
- `GET /api/search?q=...` — search indexed project/crawl data.

## Projects

- `GET /api/projects` — project list with summary.
- `POST /api/projects` — create a project, e.g. `{ "name": "Example", "targetUrl": "https://example.com" }`.
- `GET /api/projects/:id` — project detail.
- `DELETE /api/projects/:id` — delete a project and its database-owned rows. Active crawl/reconstruction work is rejected with `409`; managed crawl/reconstruction/formatted artifacts are removed after the database deletion. Partial filesystem cleanup is reported in `cleanupWarnings`.
- `GET /api/projects/:id/export` — export project data.
- `GET /api/projects/:id/backup` — download a project backup.
- `POST /api/projects/import` — import a project export.

## Crawl and assets

Asset records separate browser status/MIME/content length from independent HTTP status and stored-content status. Successful eligible browser GET/HEAD bodies are represented with `captureSource: "browser"`; independent downloads use `"direct"` and copied existing files use `"existing"`. Asset errors such as `NON_ASSET_HTML_RESPONSE`, `HTTP_406`, `HTTP_503`, and byte-limit diagnostics remain persisted rather than hidden.

- `POST /api/projects/:id/crawl` — start a crawl. Body accepts `maxPages` and `maxDepth`; defaults are 10 pages and depth 1, bounded by server configuration.
- `GET /api/projects/:id/crawl-runs` — list project runs.
- `GET /api/crawl-runs/:id` — get run state and progress.
- `POST /api/crawl-runs/:id/cancel` — request cancellation.
- `GET /api/crawl-runs/:id/assets` — paginated asset records; returns pagination metadata and a whole-run report. Query parameters: `category`, `status`, `mime`, `sourcePage`, `sortBy`, `sortDir`, `limit`, and `offset`. Supported sort fields are `discoveredAt`, `filename`, `category`, `status`, `sizeBytes`, and `mimeType`; `sortDir` is `asc` or `desc`.
- `GET /api/crawl-runs/:id/assets/:assetId/content` — safe asset content delivery for supported previews.
- `GET /api/crawl-runs/:id/archive.zip` — stream a ZIP for a terminal crawl. The manifest includes `offlineReadiness` structural checks and `localAssetChecks` for critical browser-facing paths, including literal assets recursively discovered in JavaScript, expected MIME, inferred HTTP-server MIME, and missing/mismatched-resource reasons. Archive generation does not run a browser test: `runtimeBehaviorTested` is false and `readyForLocalBrowsing` is not reported as true based on structure alone. `runtimeAssetAliases` lists same-origin static asset paths mirrored at the archive root for runtime-composed URLs (including captured WASM and web manifests), plus path collisions; data/API and cross-origin resources are excluded. Safe `/_next/static/...` aliases are retained in HTML/module references to preserve Next.js client-runtime chunk resolution. Query-specific `/_next/image` responses are stored as distinct files, and `runtimeNextImageMappings` plus an early bridge maps captured same-origin and cross-origin image URLs to local files; ambiguous optimizer mappings are reported in `runtimeNextImageMappingConflicts`. For captured routes, `runtimePageRoutes` lets the bridge use full-page navigation instead of Next.js RSC/Flight navigation, and same-origin `?_rsc` prefetch requests are aborted rather than sent to a static server; collisions are reported in `runtimePageRouteConflicts` and `offlineReadiness.unavailableRuntimePageRoutes`. HTML is rewritten without pretty-printing to preserve hydration-sensitive markup. `backendDependencies` lists non-mailto forms with their page, action, method, and the reason submission requires the original backend; no submission success is simulated. `staticServerLimitations` documents that POST requests such as Server Actions or telemetry are not handled by ordinary static HTTP servers. ZIP member paths exceeding portable length limits are stored under deterministic hash-based names, and known references are rewritten accordingly; an unrepresentable runtime root alias is reported as a conflict. Ephemeral `/cdn-cgi/challenge-platform/` requests are excluded from asset inventory as non-reusable challenge traffic. Extensionless JavaScript modules get a `.js` archive member path with known HTML/module references rewritten to it. SRI hashes for local script/style/preload resources are recalculated against final archived bytes after rewriting; external integrity attributes are unchanged. JavaScript assets that cannot be parsed for module rewriting use conservative known-asset path rewriting and are listed in `javascriptRewriteWarnings`; relative Vite preload-map paths stay relative so the runtime does not turn them into protocol-relative URLs. Exported pages prefer captured original server HTML unless it contains a cleared zero-progress loader or the settled DOM has substantially more rendered content.
- `GET /api/crawl-runs/:id/structure?limit=...&offset=...&query=...` — search and page through the real captured page, downloaded-asset, and screenshot inventory.
- `GET /api/crawl-runs/:id/preview-pages/:pageId` — serve a captured page with known local references rewritten to stored resources. The response is sandboxed by CSP; scripts and uncaptured network resources are disabled.
- `GET /api/crawl-runs/:id/preview-assets/:assetId` and `/preview-screenshots/:pageId` — serve captured preview resources only. Unsupported active content (including JavaScript and HTML assets) is rejected.
- `POST /api/crawl-runs/:id/format` — format a file, folder, or project (`{ "operation": "preview" | "apply", "mode": "file" | "folder" | "project", "path": "..." }`). Preview returns bounded diffs without writing. Apply writes a separate `artifacts/formatted/:runId` copy; unsupported/binary files are retained unchanged, source files remain read-only, and the response exposes only the first 40 bounded result summaries.
- `GET /api/crawl-runs/:id/formatted.zip` — export the formatted copy after apply.

Asset categories include `image`, `font`, `stylesheet`, `script`, `media`, `data`, `model`, `document`, `other`, and `unknown`. Asset states include `pending`, `downloaded`, `failed`, `skipped`, and `blocked`. `limit` defaults to 100 and is capped at 250; `offset` defaults to 0 and is capped at 1,000,000. Category/status/sort values are validated and invalid values return a client error. `pagination.total` reflects filtered records; `report` describes the full run. Internal storage paths are not returned.

Asset responses include the original `url`, redirect-resolved `finalUrl`, browser and download status/MIME metadata, browser request errors, request method/type/initiator, retry count, successful download time, and source pages. CSS-discovered assets also include `sourceStylesheets` and the original relative `originalReferences`; duplicate references retain all provenance. HTTP 401/403 responses are marked `blocked` (`AUTH_REQUIRED_HTTP_401` / `ACCESS_DENIED_HTTP_403`) rather than failed; crawler downloads do not replay page authorization headers or cookies. When an image-looking URL returns HTML (for example, an SPA fallback for a missing `.jpg`), the inventory retains its image category but marks it `skipped` with `NON_ASSET_HTML_RESPONSE` rather than saving HTML as an image. ZIP export removes local references to unavailable captured resources so they do not generate misleading 404s. The exact `/cdn-cgi/rum` telemetry endpoint is marked `skipped` with `NON_ASSET_TELEMETRY`, and its POST is not forwarded as an asset download.

The structure inventory contains only actual persisted page snapshots, successfully downloaded assets, and screenshots; pagination limits response size. Page previews do not execute captured JavaScript, and their CSP permits resource fetches only from this run's preview endpoints (plus inline CSS/data URLs where needed). The formatter operates on a temporary materialized copy and writes applied output separately from crawl storage; it does not change the original archive or database records.

The crawler combines original HTML, settled DOM, stylesheet and computed-rule inspection, JavaScript module references, network observations, and Performance entries. CSSOM rules resolve relative references against their declaring stylesheet, including recursively accessible imports; inline CSS resolves against the document base. Same-origin semantic interaction/scroll discovery is bounded (defaults: five interactions, eight scroll steps, ten seconds total exploration, and five seconds per interaction); set `CRAWLER_INTERACTION_DISCOVERY=false` to disable interaction discovery. Page navigation defaults to 90 seconds (`CRAWLER_TIMEOUT_MS`).

Downloads enforce redirect, timeout, per-file and total byte, asset-count, retry, and cancellation limits. Responses stream to temporary files, reject empty or content-length-truncated bodies, and validate supported image/font signatures before a successful status is persisted. Defaults include 500 assets per page, 100 MiB per file, 1 GiB per crawl, 5 minutes per resource, and two retries. The archive contains captured pages/assets and a manifest with asset outcomes/completeness. The crawl's starting page is stored as root `index.html`; the crawl must be terminal before archive generation. The result is a best-effort offline copy, not guaranteed full site parity: runtime APIs and server-rendered route data may be unavailable. Serve extracted output over HTTP rather than `file://` when testing module-based pages.

## Analysis and reconstruction

- `POST /api/crawl-runs/:id/analyze` — create an evidence-based analysis for a completed run.
- `GET /api/crawl-runs/:id/analysis` — retrieve analysis.
- `POST /api/crawl-runs/:id/reconstruct` — begin reconstruction from a completed crawl with analysis; returns a run while work proceeds asynchronously.
- `GET /api/crawl-runs/:id/reconstructions` — list reconstruction runs.

## Reconstruction Studio

- `GET /api/reconstructions/:reconstructionId/files` — list source files.
- `GET /api/reconstructions/:reconstructionId/file?path=src/App.tsx` — read a file.
- `PUT /api/reconstructions/:reconstructionId/file` — write an allowed text source file.
- `POST /api/reconstructions/:reconstructionId/build` — run the reconstruction build.
- `GET /api/reconstructions/:reconstructionId/checkpoints` — list checkpoints.
- `POST /api/reconstructions/:reconstructionId/checkpoints` — create a checkpoint.
- `POST /api/reconstructions/:reconstructionId/checkpoints/:checkpointId/restore` — restore a checkpoint.
- `POST /api/reconstructions/:reconstructionId/validate` — run build/static checks and persist a validation result.
- `GET /api/reconstructions/:reconstructionId/validations` — list validation results.
- `GET /api/reconstructions/:reconstructionId/git/status` — get local Git status.
- `POST /api/reconstructions/:reconstructionId/git/init` — initialize local Git for the reconstruction.
- `GET /api/reconstructions/:reconstructionId/preview` and `GET /api/reconstructions/:reconstructionId/preview-file/*` — serve generated reconstruction preview files.

Studio operations reject traversal and confine file access to permitted text files within the output directory. Validation score is a local heuristic (100 minus 20 per error, 8 per warning, and 3 per info); it is not WCAG certification or a visual-parity guarantee.

## AI

- `GET /api/ai/status?projectId=...` — provider/task status.
- `GET /api/ai/tasks?projectId=...` — list tasks, optionally by project.
- `POST /api/ai/tasks` — create an AI task only with explicit `sharingEnabled: true`, a 10–4000 character prompt, configured provider, and remaining token budget. Credentials are environment-only and stay server-side. The provider is disabled unless configured.

## Configuration and status

Key environment variables include `HOST`, `PORT`, `CORS_ORIGIN`, `DATABASE_PATH`, `ARTIFACTS_PATH`, `LOG_LEVEL`, `CRAWLER_MAX_PAGES`, `CRAWLER_TIMEOUT_MS`, `CRAWLER_SETTLE_DELAY_MS`, resource/asset limit variables, `CRAWLER_INTERACTION_DISCOVERY`, and `AI_PROVIDER`, `AI_API_KEY`, `AI_BASE_URL`, `AI_MODEL`, `AI_PROJECT_BUDGET_TOKENS`. Defaults and numeric bounds are defined in `apps/api/src/config.ts`; see [SYSTEM_ARCHITECTURE.md](./SYSTEM_ARCHITECTURE.md) and [SECURITY_MODEL.md](./SECURITY_MODEL.md).
