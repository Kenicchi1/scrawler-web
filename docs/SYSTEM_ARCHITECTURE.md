# System Architecture

## Workspace

- `apps/web`: React, TypeScript, Vite UI; calls the local API through `apps/web/src/api.ts`.
- `apps/api`: Fastify API, Playwright crawler, SQLite repositories, analysis, reconstruction, Studio, local Git, and optional AI adapter.
- `packages/shared`: TypeScript contracts shared by web and API.

## Data and artifacts

SQLite is the local source of truth. Projects own crawl runs; crawl runs own crawled pages, asset inventory rows, analysis reports, and reconstruction runs. Asset binary files and page artifacts are stored under the configured artifacts directory, not in SQLite.

Asset rows use a stable ID and include canonical/final URL, category/MIME, response/browser observations and request failures, size, selected metadata, source pages, discovery methods, retry/status/error, download time, hash, and storage/archive-related paths. Additive column checks migrate older page and asset tables without resetting the database.

## Crawl and asset flow

Browser response observation now retains bounded successful bodies in a per-page capture map while the page settles. Captures are associated by canonical URL and passed to asset registration before any direct request. A valid browser 200 body wins over an independent downloader result; browser 401/403/404/406 and network states stay distinct. Direct downloads use one bounded retry/backoff implementation with Retry-After support.

Captured and downloaded JavaScript is recursively scanned for static and literal dynamic imports plus literal asset URL strings in code and resource-like object properties, using the source module URL as the base. This captures references such as `/sounds/effect.mp3`, `/fonts/display.woff`, and `/textures/scene.webp` even when they're not expressed as a `src` assignment. The archive rewriter preserves quote delimiters and resolves imports to their captured archive paths. Extensionless JavaScript resources use `.js` archive paths for HTTP-server MIME compatibility and known module references are rewritten accordingly. Same-origin captured static assets, including request-observed WASM and web manifests, also receive root-path aliases for runtime-composed paths; data/API and cross-origin assets are excluded, and collisions with pages or other files are recorded in the manifest. Critical assets discovered recursively from scripts are included in `localAssetChecks`, even when absent from page-level resource lists. A module dependency that cannot be mapped is emitted as a `JAVASCRIPT_DEPENDENCY_UNAVAILABLE` warning. Structural checks are reported separately; because archive generation does not test browser runtime behavior, `readyForLocalBrowsing` is not asserted from structural checks alone. Runtime-computed URLs and paths reached only through unexplored interaction states remain outside static discovery.

1. `POST /api/projects/:id/crawl` creates a run and starts the Playwright crawler.
2. The crawler validates public HTTP(S) targets, captures same-origin pages, observes browser resources, and performs bounded scroll/interaction discovery.
3. Source HTML, settled DOM, CSS, JavaScript, network observations, and Performance entries are normalized and merged.
4. Discovered resources are registered in SQLite and downloaded sequentially with URL validation, redirect checks, retry, timeout, cancellation, and byte/count limits. Responses stream to temporary files; only complete, non-empty files that pass applicable image/font signature checks are renamed into the asset store and marked downloaded.
5. Page and asset results are persisted, including failed/skipped/blocked outcomes and discovery-limit details.
6. `GET /api/crawl-runs/:id/assets` returns a page of asset summaries, a run-wide report, and filtered pagination metadata.
7. `GET /api/crawl-runs/:id/archive.zip` streams a ZIP with URL-shaped pages/assets, rewritten known local references, screenshots, README, and a manifest. A crawl's depth-zero page is written to the root `index.html`.
8. `GET /api/crawl-runs/:id/structure` builds a bounded inventory from actual saved pages, downloaded assets, and screenshots; it supports search and pagination.
9. The page-preview route rewrites known HTML/CSS references to same-run preview endpoints. Completed page HTML may be cached with bounded memory and ETags. CSP and iframe sandboxing disable page scripts and limit resource loads to run-owned captured content.
10. The formatting API materializes a temporary local-reference tree, invokes Prettier in preview or apply mode, and optionally writes a separate complete copy beneath `artifacts/formatted/:runId`. Unsupported/binary files are preserved unchanged, symlinks are not followed, and source crawl files are not modified. The separate tree can be exported as a ZIP.

Project deletion is guarded while crawl/reconstruction work is active. SQLite cascades related rows; only known project-owned files and run-owned output directories are eligible for post-delete cleanup, and cleanup warnings are returned rather than silently ignored.

## Current asset API

- `GET /api/crawl-runs/:id/assets`: pagination plus optional category/status filters; report covers the whole run. Local storage and archive paths are omitted from API results.
- `GET /api/crawl-runs/:id/archive.zip`: terminal crawl export; rejects pending/running runs.
- `GET /api/crawl-runs/:id/structure`: searchable/paginated actual crawl file inventory.
- `GET /api/crawl-runs/:id/preview-pages/:pageId` and preview resource routes: isolated, script-disabled preview of captured content.
- `POST /api/crawl-runs/:id/format` and `GET /api/crawl-runs/:id/formatted.zip`: preview or apply Prettier formatting into a separate copy.

Other APIs cover health, projects, crawl lifecycle/results, analysis, reconstruction, Studio, validation, AI tasks, platform status, notifications, and project import/export. See [API_DOCUMENTATION.md](./API_DOCUMENTATION.md).

## Current UI shape

The React router provides Overview, Projects, project creation/detail, History, Activity placeholder, and AI settings. Project detail uses workflow tabs including Assets and Structure; Structure contains the searchable file tree, responsive isolated preview, and separate-copy formatter. The preview intentionally omits JavaScript behavior.

## Security boundaries

The API binds to loopback by default. URL checks restrict targets to HTTP(S), reject credentials and private-network resolutions, and the browser context routes requests through public-URL validation. Resource downloads manually revalidate redirects. Preview and formatter paths are confined to managed artifact locations, with symlink components rejected. Native robots/sitemap fetch redirect handling and DNS-to-connection rebinding remain limitations; see [SECURITY_MODEL.md](./SECURITY_MODEL.md).
