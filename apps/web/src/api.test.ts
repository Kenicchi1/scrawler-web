import { afterEach, describe, expect, it, vi } from "vitest";
import { getAnalysis, getHealth } from "./api";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getAnalysis", () => {
  it("returns null for a run that has no report yet", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 204 })));

    await expect(getAnalysis("run-id")).resolves.toBeNull();
  });
});

describe("getHealth", () => {
  it("returns live API and database health", async () => {
    const health = { status: "ok", database: "connected", timestamp: "2026-12-28T11:00:00.000Z" };
    const fetchMock = vi.fn().mockResolvedValue(Response.json(health));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getHealth()).resolves.toEqual(health);
    expect(fetchMock).toHaveBeenCalledWith("/api/health");
  });

  it("surfaces health endpoint failures", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 503 })));

    await expect(getHealth()).rejects.toThrow("Could not check API health (HTTP 503)");
  });
});
