# Scrawler — Website Frontend Extractor

Scrawler is a local TypeScript workspace for crawling authorized public websites, cataloguing fetched assets, exporting crawl archives, generating evidence-based analysis, and editing a starter React/Vite reconstruction.

## Current implementation

Implemented workflows include durable local project CRUD and guarded deletion; bounded Playwright crawling and cancellation; persisted page, crawl, and asset data; searchable crawl-file structure and isolated captured-page previews; Prettier formatting into a separate exportable copy; category/status/MIME/source-page asset filters and sorting; paginated inventory and media/image previews; ZIP export; analysis; reconstruction; Studio files, checkpoints, builds, validation, and local Git initialization; and an optional server-configured AI adapter with per-task sharing opt-in.

Crawls support Balanced and Patient page-readiness waits, plus optional CSS selectors for a visible ready element and a loading indicator. These bounded waits help with delayed homepages and loader screens; they cannot guarantee capture of every site's final state.

Browser-observed successful GET responses are now captured and reused as the asset source when Playwright successfully receives them. This prevents an independent downloader with fewer request capabilities from replacing a browser HTTP 200 JSON/image/media response with an unrelated 401 or 404. Browser status, MIME, content length, capture provenance, independent HTTP status, retries, and stored-content status remain separate. HTML fallbacks returned for image-looking URLs are retained as diagnostics rather than saved as assets. Direct downloading remains for resources not received by the browser, with bounded Retry-After, HTTP-date, jitter, transient-network, timeout, cancellation, and byte-limit handling.

Static and literal dynamic JavaScript module references are discovered from captured or directly downloaded script bodies and rewritten against the source script URL. Module string delimiters are preserved during rewriting; missing literal dependencies are listed in `javascriptRewriteWarnings` and prevent the manifest from reporting local-browsing readiness. Runtime-computed imports remain inherently undiscoverable in advance.

The UI uses a graphite monochrome shell with project tabs, responsive navigation and Studio panels, accessible dialogs/drawers, toast notifications, loading/error/empty states, and reduced-motion handling. Captured-page previews disable scripts and restrict network loads to captured resources; they are not interactive reproductions. Formatting never modifies crawl originals and preserves non-formatted files in the exported copy. Automated component/API tests are present. Full browser E2E workflows and a controlled real-browser crawler fixture have **not** been implemented or verified. See [docs/IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md).

Extraction is budgeted and cannot guarantee a complete offline mirror of arbitrary websites. Crawl archives prefer the original server HTML when available to preserve the DOM structure expected by interactive scripts, but use the settled DOM when it has cleared a zero-progress loading state. HTML is formatted without reformatting inline scripts, and known references are rewritten to captured assets. Runtime behavior may still depend on the source site's APIs, authentication, or uncaptured resources. Read [docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md) and [docs/SECURITY_MODEL.md](docs/SECURITY_MODEL.md) before use.

## Requirements and setup

- Node.js 22 or newer
- npm 10 or newer

```powershell
npm.cmd install
Copy-Item .env.example .env
npm.cmd run dev
```

Open `http://localhost:5173`. By default, the API listens on `http://127.0.0.1:8787`. Set local paths and optional crawler/AI settings in `.env`; keep credentials private.

## Validation commands

```powershell
npm.cmd test
npm.cmd run test -w apps/web
npm.cmd run typecheck
npm.cmd run build
npm.cmd run lint
git diff --check
```

The root `test` script runs the API suite; run the web workspace test command separately. The current `lint` scripts are TypeScript checks, not ESLint.

## Storage and security

SQLite is the source of truth (`apps/api/data/scrawler.db` by default); crawl artifacts are stored under `apps/api/data/artifacts`. Override these with `DATABASE_PATH` and `ARTIFACTS_PATH`. The API binds to loopback by default. Public HTTP(S) destinations are resolved, checked against private/special-use ranges, and connected to using the validated IP; redirects are manually revalidated and bounded. These controls are not a substitute for OS-level egress isolation or a hardened browser sandbox.

See [docs/API_DOCUMENTATION.md](docs/API_DOCUMENTATION.md) for routes and [docs/TESTING_STRATEGY.md](docs/TESTING_STRATEGY.md) for measured coverage and gaps.
