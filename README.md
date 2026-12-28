# Scrawler

<p align="center">
  <strong>CRAWL · INSPECT · EXPORT</strong><br>
  <sub>A local-first workspace for capturing and reviewing authorized websites.</sub>
</p>

<p align="center">
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white" alt="Node.js 22 or newer"></a>
  <a href="https://react.dev/"><img src="https://img.shields.io/badge/React-18-149ECA?logo=react&logoColor=white" alt="React 18"></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.7%2B-3178C6?logo=typescript&logoColor=white" alt="TypeScript 5.7 or newer"></a>
  <a href="https://playwright.dev/"><img src="https://img.shields.io/badge/Browser-Playwright-2EAD33?logo=playwright&logoColor=white" alt="Playwright browser automation"></a>
</p>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#how-it-works">Workflow</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#documentation">Documentation</a>
</p>

## Features

<sub>01 / CAPTURE</sub>

- **Browser-based crawling** — run bounded crawls with page and depth limits, and follow progress or crawl issues.
- **Page and asset review** — inspect captured pages, downloaded resources, response details, and source pages.

<sub>02 / WORK WITH RESULTS</sub>

- **Analysis and reconstruction** — generate evidence-based analysis or an editable React/Vite reconstruction from a crawl.
- **Validation tools** — review reconstruction checks, format a separate copy, and inspect build or validation results.

<sub>03 / KEEP IT LOCAL</sub>

- **Archive export** — download a ZIP with a manifest and structural checks for local assets.
- **Project workspace** — manage projects, crawl runs, and captured data from one dashboard.

## How it works

`CREATE PROJECT` → `SET LIMITS` → `CRAWL` → `INSPECT` → `ANALYZE / EXPORT`

1. **Create a project** with the URL of a site you are authorized to crawl.
2. **Set crawl limits.** Depth is the number of link levels followed from the starting page; the page limit caps pages captured.
3. **Run and inspect.** Review the crawl, captured pages and assets, and any reported issues.
4. **Continue with the results.** Use optional analysis/reconstruction tools or download the captured files as a ZIP.

> **Archive note:** an exported ZIP is a static capture, not a guarantee that every site feature will work offline. See [Known limitations](docs/KNOWN_LIMITATIONS.md).

## Tech stack

<sub>04 / THE TOOLING</sub>

| Layer | Stack |
| --- | --- |
| Web app | React 18 · Vite · TypeScript |
| API | Node.js 22+ · Fastify |
| Browser capture | Playwright · Chromium |
| Local data | SQLite · local artifact storage |
| Tests | Vitest · Node.js test runner · browser fixtures |

## Quick start

<sub>05 / RUN LOCALLY</sub>

> **Requirements:** Node.js 22 or newer and npm 10 or newer.

```powershell
npm.cmd install
Copy-Item .env.example .env
npm.cmd run dev
```

| Service | Address |
| --- | --- |
| Web app | `http://127.0.0.1:5173` |
| API | `http://127.0.0.1:8787` |

The database defaults to `apps/api/data/scrawler.db`; crawl artifacts are stored locally. See `.env.example` for configuration options.

## Validation

<sub>06 / CHECK YOUR CHANGES</sub>

Run these commands from the repository root:

```powershell
npm.cmd test
npm.cmd run test -w apps/web
npm.cmd run typecheck
npm.cmd run build
```

`npm.cmd run lint` is also available. The current scripts use TypeScript checks rather than ESLint.

## Data and safe use

<sub>07 / LOCAL-FIRST BY DEFAULT</sub>

> **Use responsibly:** crawl only websites you own or have permission to access.

The API binds to loopback by default, and target URLs are validated to reduce access to local or private network services. SQLite is the source of truth; project data and crawl artifacts remain on the local machine.

Archive checks are structural and do not run the exported site in a browser. Dynamic behavior, backend-dependent forms, authentication, and cross-origin services may not work in an offline copy.

## Documentation

<sub>08 / GO DEEPER</sub>

| Topic | Guide |
| --- | --- |
| Architecture and data flow | [System architecture](docs/SYSTEM_ARCHITECTURE.md) |
| Routes and archive behavior | [API documentation](docs/API_DOCUMENTATION.md) |
| URL validation and data boundaries | [Security model](docs/SECURITY_MODEL.md) |
| Archive and runtime caveats | [Known limitations](docs/KNOWN_LIMITATIONS.md) |
| Current implementation | [Implementation status](docs/IMPLEMENTATION_STATUS.md) |
| Test coverage and gaps | [Testing strategy](docs/TESTING_STRATEGY.md) |

---

## Creator

Scrawler is an independent project created by **ReepNayr** and **Kenicchi**.

<sub>Indonesia · December 21, 2026</sub>
