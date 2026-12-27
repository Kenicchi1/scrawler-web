# Changelog

## Unreleased

- Recursively discover literal font, image, audio/video, model, and WASM URLs embedded in JavaScript resource objects, and include nested critical assets in archive readiness diagnostics.
- Preserved safe Next.js static chunk root URLs through archive rewriting, stored query-specific image-optimizer results separately, and reported form submissions that require a backend.
- Added an HTTP-served Chromium archive regression covering Next-style chunks, client-side controls, image loading, local routes, browser errors, and backend-dependent forms.
- Prevented archive pretty-printing from changing hydration-sensitive React markup, and added static-route navigation plus captured cross-origin image mapping for Next.js sites.
- Fixed recursive dependency discovery for browser-captured JavaScript, corrected rewritten module literal quoting, and surfaced missing module dependencies in archive readiness diagnostics.
- Added bounded reuse of successful Playwright response bodies for assets, including public JSON/XHR/fetch data and media, with browser/direct/existing provenance.
- Improved HTTP status and MIME classification, HTML fallback diagnostics, retry reporting, and Retry-After/HTTP-date backoff handling.
- Updated asset inventory to distinguish browser-captured, directly downloaded, and re-used stored resources.
- Added controlled HTTP retry, 406, HTML fallback, and status-classification regression coverage.
- Added project Structure browsing with a searchable, paginated inventory of captured pages, downloaded assets, and screenshots.
- Added a sandboxed page preview that disables scripts and restricts resources to the selected crawl.
- Added Prettier preview/apply workflows that preserve originals, create a complete separate formatted copy, and export it as a ZIP.
- Hardened project creation/deletion feedback and scoped artifact cleanup; active crawl/reconstruction jobs now prevent deletion.
- Fixed project summaries to read the persisted analysis report format, restoring project-list access for existing crawl data.
- Added API and UI regression coverage and updated workspace/security/limitations documentation.

## 2026-12-03

- Added the initial per-crawl asset inventory panel with category/status filters, pagination, summary metrics, and loading/error/empty states.
- Added responsive inventory styling and prevented mobile crawl-control overflow.
- Audited the implementation against the master prompt and synchronized status, roadmap, architecture, security, testing, and limitation documentation. The full UI redesign remains incomplete.

## 2026-12-02

- Added the run-level asset inventory API with filtering, pagination, and aggregate completeness reporting.
- Integrated persisted asset inventory, hashes, statuses, metadata, and partial-failure reporting into streamed ZIP archives.
- Expanded asset discovery across HTML, rendered DOM, CSS, JavaScript, browser observations, Performance entries, lazy loading, and bounded interactions.
- Added the SQLite asset foundation, type registry, selected image metadata extraction, content hashes, retry/status tracking, and resource limits.

## 2026-12-01

- Added Phase 2 crawl run and crawled-page persistence.
- Added Playwright crawler foundation with page and depth limits.
- Added public-URL validation and private-network SSRF guards.
- Added project crawl controls and live crawl-result UI.

## 2026-12-01

- Created the Phase 1 application foundation.
- Added local project persistence and REST APIs.
- Added the responsive React workspace dashboard.
- Added implementation and security documentation.
