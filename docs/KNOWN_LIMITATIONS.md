# Known Limitations

## Asset discovery and archive

- Extraction is bounded, not exhaustive. Pages are limited by configured page/depth, per-page asset count, byte budgets, scroll steps, interaction count, and exploration time. Dynamic URLs, runtime-generated resources, API state, and resources revealed beyond these limits may be missed.
- Discovery covers source HTML, settled DOM, CSS/CSSOM, JavaScript references, browser observations, Performance entries, scrolling, and conservative same-origin interactions. Cross-origin stylesheets that cannot be read are reported; `CrawledPage.discoveryLimitsReached` and interaction metadata exist but are not surfaced in the asset UI.
- `data:` and `blob:` URLs are not normalized into downloadable inventory entries. Unknown types can be recorded but are marked skipped instead of archived as binary data.
- Image dimensions are extracted for selected PNG/JPEG/GIF/WebP formats only. Video/audio duration, full font metadata, and several other type-specific fields are not extracted.
- Content-hash duplicates are reported, but distinct URLs are downloaded and stored separately before the hash is known; their files/bytes are not deduplicated.
- The API exposes source-page and discovery-method arrays, but the UI does not yet display complete asset details. Archive member paths are computed during ZIP generation and are not persisted to the inventory row.
- Asset requests run sequentially within a page. Defaults are 500 discovered assets per page, 100 MiB per file, 1 GiB per crawl, a 5-minute per-resource timeout, and two exponential-backoff retries. Large or slow resources may be skipped or fail within those budgets.
- Crawls wait for common loading indicators and a bounded settle period. The captured settled DOM may show the page after entrance/loading animations, not replay them.
- Page readiness can use Balanced or Patient waits and optional CSS selectors for visible content and loading indicators. Waiting is bounded (15 or 45 seconds after initial load checks); continuously changing pages or loaders that do not match the built-in/custom selectors may still be captured before the intended state. Readiness timeouts and selector problems are shown in each page's crawl diagnostics.
- Referenced animation files are downloaded when discoverable: animated image/video formats, Lottie JSON and `.lottie` bundles, their referenced external image assets, and animation resources referenced by HTML data attributes, CSS, or scripts. CSS/JS animations are preserved as source files, not replayed by the isolated page preview. Canvas/WebGL-generated frames, runtime-only blobs, authenticated resources, and undisclosed animation endpoints may remain unavailable.
- ZIP exports prefer the original server HTML to preserve client-script structure. They use the settled DOM when it clears a zero-progress loader or contains substantially more rendered content, which helps preserve client-rendered pages; this still does not archive runtime APIs or guarantee interactive behavior.
- Static imports and literal dynamic imports are discovered recursively from captured/downloaded JavaScript and rewritten relative to the source module. Captured same-origin static assets also receive root-path aliases, so runtime-composed asset paths can resolve without matching a complete URL literal. Data/API and cross-origin resources are not given these aliases. Import paths computed at runtime, opaque bundler chunk maps, imports not observed or statically represented as literals, and inaccessible dependencies can remain unavailable; the manifest records unresolved literal imports and marks structural checks as failed.
- ZIPs are not guaranteed offline-ready mirrors. Authenticated content, server-rendered route data, browser storage, DRM-protected media, canvas/WebGL source assets, temporary runtime resources, inaccessible stylesheets, and unsupported/blocked resources may be absent.
- The ZIP manifest reports `structuralChecksPassed`, but archive generation does not execute the ZIP in a browser. `runtimeBehaviorTested` remains false and `readyForLocalBrowsing` remains false unless runtime verification is added; structural checks alone do not claim readiness. `runtimeAssetAliases` reports mapped root aliases and collisions with archived pages, reserved files, or other assets; `unavailableRuntimeAssetPaths` counts those collisions.
- JavaScript assets that cannot be parsed for module rewriting use conservative known-asset path rewriting and are listed in `javascriptRewriteWarnings`; these warnings make the structural readiness result false.
- Image-like URLs that return HTML are skipped rather than saved as broken image files; references to unavailable captured assets are omitted from exported HTML/CSS. HTTP 401/403 API responses remain blocked, and upstream 5xx responses can remain failed after retries.
- Successful browser responses are reused only for eligible GET/HEAD observations and bounded by per-resource and crawl byte limits. If Playwright does not expose a reusable body, or cancellation/size/content validation fails, direct download remains the fallback.
- ZIP pages retain URL-shaped paths and the root `index.html` is the crawl's starting page, including after redirect. Serve the extracted folder over HTTP rather than `file://`.

## UI and workflow

- The Structure tab inventories persisted page snapshots, downloaded assets, and screenshots; it is not a view of uncaptured server files or a complete remote filesystem.
- Captured-page previews are read-only and disable JavaScript, form submission, network connections, and uncaptured resources. Sites that require client-side execution, authentication, browser storage, or APIs will not behave as they do on the live site.
- Structure searches and inventory are paginated; a very large crawl may require loading additional pages to browse its full tree.
- Formatting supports Prettier parsers for common HTML, CSS, JS/TS, JSON, SVG, and XML formats. Unsupported, binary, oversized, malformed, and configured minified vendor files are reported as skipped or failed and remain unmodified. Apply creates an independent copy and preserves other files; it does not guarantee that the copied site is deployable or behaviorally equivalent.
- Preview caching and ETags reduce repeated processing for completed pages, but no controlled before/after latency benchmark has been run. Browser-based performance and responsive visual verification remain outstanding.
- A Chromium fixture serves generated archives over HTTP and checks captured HTML/CSS/module references and runtime-composed image paths. Full application browser E2E and visual regression coverage are not implemented. Accessibility/keyboard, contrast, tablet/mobile behavior, and complete user workflows need manual verification.
- The Studio is a reconstruction source editor, not a full IDE. Activity remains a disclosed placeholder.

## Security and deployment

- SQLite and artifacts are local and intended for single-user development; distributed/multi-user deployment needs separate infrastructure and authentication.
- `robots.txt` and sitemap fetches validate their initial URL but currently follow native-fetch redirects without validating the redirect destination. DNS is resolved before requests but is not pinned to the actual connection, so DNS rebinding cannot be ruled out.
- No hosted collaboration, remote Git push, RBAC, distributed workers, or external object storage is implemented.
