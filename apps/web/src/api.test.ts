import { afterEach, describe, expect, it, vi } from "vitest";
import { getAnalysis } from "./api";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getAnalysis", () => {
  it("returns null for a run that has no report yet", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 204 })));

    await expect(getAnalysis("run-id")).resolves.toBeNull();
  });
});
