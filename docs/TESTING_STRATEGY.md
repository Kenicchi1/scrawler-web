# Testing Strategy

## Commands

Run from the repository root:

```powershell
npm.cmd test
npm.cmd run test -w apps/web
npm.cmd run typecheck
npm.cmd run build
npm.cmd run lint
git diff --check
```

The root `test` script runs the API suite only; web tests must be invoked separately. The current `lint` scripts run TypeScript project checks and are not ESLint rulesets.

## Automated coverage

Coverage includes controlled public-HTTP 503/429 retry fixtures, POST retry exclusion, Retry-After seconds, HTML fallback asset rejection, 401/403/406/503 status classification, MIME/signature validation, database inventory outcomes, archive generation, multi-address DNS fallback, and UI asset diagnostics. Browser response reuse and full crawler E2E remain controlled-fixture follow-up work unless a future test explicitly starts the Playwright crawler.

The API suite (`apps/api/test/health.test.ts`) covers project and crawl lifecycle, URL validation, persistence, asset registration/reporting/filtering/pagination/statuses, resource discovery helpers, bounded downloads, archive manifests and rewriting, analysis, reconstruction/Studio, validation, AI defaults/opt-in, and platform features. It also exercises guarded project deletion, structure inventory, CSP-isolated page previews, formatter preview/apply, complete separate-copy preservation, and ZIP export. A Chromium archive fixture serves generated ZIP contents over HTTP and verifies HTML/CSS/module references, dynamically composed same-origin image/WASM/manifest paths, extensionless module MIME handling, API/cross-origin URL preservation, alias collision diagnostics, missing-resource and MIME diagnostics, and absence of local 404s or page errors. Security regressions include blocked IP and mixed DNS answers, validated-address connection pinning, redirect validation and hop limits, request timeouts, byte limits, and cancellation behavior. Controlled HTTP fixtures verify retry recovery from 429, connection-reset, and 503 responses for GET (without retrying POST or permanent 404), final redirect URL preservation, CSSOM source-relative resolution and provenance, explicit telemetry-vs-failure status handling, contextual resource filtering, persisted browser failure metadata, and image/font signature checks.

The web Vitest suite uses jsdom for Modal keyboard/focus/backdrop behavior, Toast lifecycle/accessibility, skeleton states, asset inventory filtering/sorting/pagination/metadata and safe preview behavior, and Structure Explorer page preview/format controls. It also exercises loading, empty, and error states through component/integration tests. These are component-level tests, not browser end-to-end coverage.

At the end of Phase 10, the recorded results were API 26/26 and web 21/21 passing; workspace typecheck, production build, lint scripts, and `git diff --check` passed. These are the latest recorded results, not a claim that the commands were re-run during the documentation-only Phase 11 changes.

## Gaps and verification status

- There is no full browser E2E suite or visual regression suite for the complete application workflow and responsive layouts.
- Tests do not establish security isolation equivalent to a hardened sandbox for third-party JavaScript.
- The complete crawl pipeline against a controlled local website, including real lazy-loaded resource discovery and browser cancellation under varied network failures, is not fully covered end-to-end.
- UI component tests do not replace manual screen-reader, contrast, keyboard, tablet, or mobile verification. No manual browser testing is claimed.
- AI provider connectivity requires external credentials/configuration and is not established by default-configuration tests.
- `npm.cmd audit --omit=dev` reported zero advisories at the Phase 10 verification point. A full audit reported six advisories in the development/test dependency chain (3 moderate, 1 high, 2 critical); they remain a known dependency risk and were not resolved as part of these phases.

Report only checks actually run. When changing implementation, run the focused tests first, then the required repository commands and clearly distinguish automated verification from manual inspection.
