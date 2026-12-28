import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@extractor/shared";
import App from "./App";

const api = vi.hoisted(() => ({
  createAiTask: vi.fn(),
  createProject: vi.fn(),
  deleteProject: vi.fn(),
  getAiStatus: vi.fn(),
  getAiTasks: vi.fn(),
  getHealth: vi.fn(),
  getLocalAuth: vi.fn(),
  getPlatformStatus: vi.fn(),
  getProjects: vi.fn()
}));

vi.mock("./api", () => api);
vi.mock("./pages/ProjectDetailPage", () => ({ ProjectDetailPage: () => null }));

const platformStatus = {
  projects: 0,
  crawlRuns: 0,
  reconstructionRuns: 0,
  validationRuns: 0,
  aiTasks: 0,
  unreadNotifications: 0
};

function makeProject(index: number, status: string = "draft"): Project {
  return {
    id: `project-${index}`,
    name: `Project ${index}`,
    targetUrl: `https://site-${index}.example.test/`,
    status: status === "running" ? "crawling" : status as Project["status"],
    createdAt: "2026-12-28T10:00:00.000Z",
    updatedAt: "2026-12-28T11:00:00.000Z",
    latestCrawl: status === "running" || status === "pending"
      ? {
          id: `run-${index}`,
          status,
          pagesCrawled: index === 1 ? 12 : 0,
          maxPages: index === 1 ? 30 : 10,
          createdAt: "2026-12-28T10:00:00.000Z"
        }
      : null
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mountApp() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root?.render(<MemoryRouter><App /></MemoryRouter>));
  return container;
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

async function click(element: Element | null) {
  await act(async () => {
    element?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

describe("Overview dashboard", () => {
  afterEach(() => {
    if (root) act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    vi.clearAllMocks();
  });

  it("keeps loading separate from idle and empty states", async () => {
    let resolveProjects: (projects: Project[]) => void = () => {};
    let resolveStatus: (status: typeof platformStatus) => void = () => {};
    api.getProjects.mockReturnValue(new Promise<Project[]>((resolve) => { resolveProjects = resolve; }));
    api.getPlatformStatus.mockReturnValue(new Promise<typeof platformStatus>((resolve) => { resolveStatus = resolve; }));
    api.getHealth.mockResolvedValue({ status: "ok", database: "connected", timestamp: "2026-12-28T11:00:00.000Z" });

    const app = mountApp();
    expect(app.textContent).toContain("Loading crawl status");
    expect(app.textContent).toContain("Loading projects");
    expect(app.textContent).not.toContain("No crawls running right now");
    expect(app.textContent).not.toContain("No projects yet");

    await act(async () => {
      resolveProjects([]);
      resolveStatus(platformStatus);
    });
    await settle();
    expect(app.textContent).toContain("No crawls running right now.");
    expect(app.textContent).toContain("No projects yet");
    expect(app.querySelectorAll(".workspace-total")).toHaveLength(4);
  });

  it("does not render empty-state claims or zero totals when the first load fails", async () => {
    api.getProjects.mockRejectedValue(new Error("API unavailable"));
    api.getPlatformStatus.mockResolvedValue(platformStatus);
    api.getHealth.mockRejectedValue(new Error("Could not check API health (HTTP 503)"));

    const app = mountApp();
    await settle();

    expect(app.querySelector('[role="alert"]')?.textContent).toContain("Dashboard data could not be loaded");
    expect(app.textContent).not.toContain("No crawls running right now.");
    expect(app.textContent).not.toContain("No projects yet");
    expect(app.querySelectorAll(".workspace-total")).toHaveLength(0);
    expect(app.textContent).toContain("No response");
  });

  it("shows a single active crawl with its detail link and page limit", async () => {
    api.getProjects.mockResolvedValue([makeProject(1, "running")]);
    api.getPlatformStatus.mockResolvedValue({ ...platformStatus, projects: 1, crawlRuns: 1 });
    api.getHealth.mockResolvedValue({ status: "ok", database: "connected", timestamp: "2026-12-28T11:00:00.000Z" });

    const app = mountApp();
    await settle();

    expect(app.querySelector(".queue-count")?.textContent).toContain("1 active");
    expect(app.querySelectorAll(".crawl-queue-item")).toHaveLength(1);
    expect(app.querySelector(".crawl-queue-item")?.getAttribute("href")).toBe("/projects/project-1");
    expect(app.textContent).toContain("12 pages captured · Limit: 30 pages");
  });

  it("shows all active crawl rows and page counts without a completion percentage", async () => {
    const noPageLimit = makeProject(5, "pending");
    if (noPageLimit.latestCrawl) noPageLimit.latestCrawl.maxPages = 0;
    api.getProjects.mockResolvedValue([
      makeProject(1, "running"),
      makeProject(2, "pending"),
      makeProject(3, "running"),
      makeProject(4, "running"),
      noPageLimit
    ]);
    api.getPlatformStatus.mockResolvedValue({ ...platformStatus, projects: 5, crawlRuns: 5 });
    api.getHealth.mockResolvedValue({ status: "ok", database: "connected", timestamp: "2026-12-28T11:00:00.000Z" });

    const app = mountApp();
    await settle();

    expect(app.querySelectorAll(".crawl-queue-item")).toHaveLength(5);
    expect(app.querySelector(".queue-count")?.textContent).toContain("5 active");
    expect(app.textContent).toContain("12 pages captured · Limit: 30 pages");
    expect(app.textContent).toContain("Page limit not available");
    expect(app.querySelectorAll(".crawl-page-meter")).toHaveLength(4);
    const meter = app.querySelector('[role="meter"]');
    expect(meter?.getAttribute("aria-valuenow")).toBe("12");
    expect(meter?.getAttribute("aria-valuemax")).toBe("30");
    expect(app.querySelector(".crawl-queue-item")?.getAttribute("href")).toBe("/projects/project-1");
  });

  it("shows service issues by label and explains failed health checks", async () => {
    api.getProjects.mockResolvedValue([makeProject(1, "failed")]);
    api.getPlatformStatus.mockResolvedValue({ ...platformStatus, projects: 1 });
    api.getHealth
      .mockResolvedValueOnce({ status: "ok", database: "degraded", timestamp: "2026-12-28T11:00:00.000Z" })
      .mockRejectedValueOnce(new Error("Could not check API health (HTTP 503)"));

    const app = mountApp();
    await settle();
    expect(app.textContent).toContain("APIHealthy");
    expect(app.textContent).toContain("DatabaseIssue");
    expect(app.textContent).toContain('Database reports status "degraded".');
    expect(app.querySelector(".project-row .status")?.textContent).toBe("Failed");

    await click(Array.from(app.querySelectorAll("button")).find((button) => button.textContent?.includes("Refresh")) ?? null);
    await settle();
    expect(app.textContent).toContain("No response");
    expect(app.textContent).toContain("Could not check API health (HTTP 503)");
  });

  it("keeps the last successful project list when a refresh fails", async () => {
    api.getProjects
      .mockResolvedValueOnce([makeProject(1)])
      .mockRejectedValueOnce(new Error("temporary request failure"));
    api.getPlatformStatus.mockResolvedValue(platformStatus);
    api.getHealth.mockResolvedValue({ status: "ok", database: "connected", timestamp: "2026-12-28T11:00:00.000Z" });

    const app = mountApp();
    await settle();
    expect(app.textContent).toContain("Project 1");

    const refreshButton = Array.from(app.querySelectorAll("button")).find((button) => button.textContent?.includes("Refresh"));
    await click(refreshButton ?? null);
    await settle();

    expect(app.textContent).toContain("Dashboard refresh failed; showing the last successful data.");
    expect(app.textContent).toContain("Project 1");
    expect(app.textContent).not.toContain("No projects yet");
  });

  it("keeps the existing new-project modal reachable from Overview", async () => {
    api.getProjects.mockResolvedValue([]);
    api.getPlatformStatus.mockResolvedValue(platformStatus);
    api.getHealth.mockResolvedValue({ status: "ok", database: "connected", timestamp: "2026-12-28T11:00:00.000Z" });

    const app = mountApp();
    await settle();
    expect(app.querySelectorAll(".dashboard-heading-actions .primary-button")).toHaveLength(1);
    await click(Array.from(app.querySelectorAll("button")).find((button) => button.textContent?.includes("New project")) ?? null);
    expect(app.querySelector('[role="dialog"]')?.textContent).toContain("Create project");
  });

  it("keeps mobile navigation routes reachable and closes the menu after navigation", async () => {
    api.getProjects.mockResolvedValue([]);
    api.getPlatformStatus.mockResolvedValue(platformStatus);
    api.getHealth.mockResolvedValue({ status: "ok", database: "connected", timestamp: "2026-12-28T11:00:00.000Z" });

    const app = mountApp();
    await settle();
    await click(app.querySelector('.mobile-menu-toggle[aria-label="Open navigation menu"]'));
    expect(app.querySelector(".mobile-menu-toggle")?.getAttribute("aria-expanded")).toBe("true");

    await click(app.querySelector('.main-nav a[href="/projects"]'));
    await settle();
    expect(app.querySelector("h1")?.textContent).toBe("Projects");
    expect(app.querySelector(".mobile-menu-toggle")?.getAttribute("aria-expanded")).toBe("false");
  });
});
