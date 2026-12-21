# Implementation Status

## Current workspace update

The project-detail workspace now includes a searchable, paginated Structure tab backed by persisted crawl pages, downloaded assets, and screenshots. Captured pages are previewed in a restrictive sandbox; this is intentionally a non-executing preview. Prettier can preview diffs or create an independent formatted copy for a file, folder, or run, with an exportable ZIP. Project creation is read back from SQLite, and project deletion rejects active work and reports scoped artifact-cleanup warnings.

Existing Playwright crawling, SQLite data, asset inventory/reporting, ZIP export, analysis, reconstruction, Studio, local Git, and optional AI configuration are retained.

Successful Playwright GET/HEAD response bodies are now bounded and reusable in the asset pipeline. Browser capture avoids unnecessary repeat downloads and preserves browser status/MIME separately from direct download status. HTML fallbacks for asset-looking URLs are classified as non-asset diagnostics. Retry handling honors Retry-After seconds and dates, uses bounded exponential jitter, and reports additional attempts separately from initial attempts.

## Capability status

- **Crawl and asset extraction:** Playwright remains the active crawler. Discovery is multi-source and bounded; URL, redirect, timeout, retry, byte, and cancellation controls are enforced. Completeness is not guaranteed.
- **Projects and persistence:** local SQLite CRUD is implemented. Project creation returns the persisted record. Deletion cascades database-owned records and cleans managed artifacts only when no crawl/reconstruction job is active.
- **Assets and archives:** the API and UI expose inventory, filters, sorting, metadata, outcomes, and ZIP export with an asset manifest.
- **Structure and preview:** real captured files are searchable and paginated. Known references are rewritten to captured-resource routes. The preview disables scripts and constrains resource requests to the selected run.
- **Formatting:** Prettier supports common HTML, CSS, JS/TS, JSON, SVG, and XML formats. Preview is non-writing; apply writes a complete separate copy and leaves crawl originals unchanged. Unsupported/binary resources are copied unchanged; symlinks are not followed.
- **Analysis, reconstruction, and Studio:** evidence-based analysis, reconstruction, checkpoints, builds, validation, and local Git operations remain available.
- **Responsive UI and feedback:** existing graphite design, tabs, responsive layout, dialogs, loading/error/empty states, and toast notifications are retained.

## Phase status

| Phase | Current status |
| --- | --- |
| 1. Audit | Repository and existing workflows audited before this implementation. |
| 2. Backend asset foundation | Implemented with persisted outcomes, source metadata, retries, and limits. |
| 3. Discovery improvements | Implemented as bounded multi-source Playwright discovery; full extraction cannot be guaranteed. |
| 4. Archive improvements | Implemented with streamed ZIPs, rewritten references, and a manifest. |
| 5. API and shared types | Implemented for projects, crawls, assets, structure, preview, formatting, analysis, and reconstruction workflows. |
| 6. Design foundation | Implemented with graphite tokens, typography, and accessible focus states. |
| 7. Application shell | Implemented with responsive navigation and contextual project views. |
| 8. Page redesign | Implemented across project workflows, including Assets and Structure tabs. |
| 9. Interaction and responsive refinement | Substantially implemented; manual assistive-technology and device testing remains. |
| 10. Regression testing | API and component tests exist; full browser E2E and controlled real-browser crawler tests remain gaps. |
| 11. Documentation | Updated with current workspace/preview/formatter behavior and limits. |

## Outstanding verification and limitations

- Full browser E2E, visual regression, and manual keyboard/screen-reader/responsive verification have not been completed.
- The preview intentionally does not run page JavaScript and cannot reproduce behavior requiring APIs, authentication, browser storage, or client-side routing.
- No controlled before/after latency benchmark has been run for preview caching.
- Crawling and formatting have operational limits; inaccessible, unsupported, or oversized resources may remain unavailable.
- Robots/sitemap redirect validation and DNS-to-connection behavior remain subject to the limitations documented in [SECURITY_MODEL.md](./SECURITY_MODEL.md).

Run the commands in [TESTING_STRATEGY.md](./TESTING_STRATEGY.md) and report only checks actually executed for the current worktree.
