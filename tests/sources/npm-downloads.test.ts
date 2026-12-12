import { describe, expect, it } from "vitest";
import { npmDownloadsSource } from "../../src/sources/npm-downloads.js";
import { fixtureFetch } from "../helpers/fixture-fetch.js";
import { sourceContext } from "../helpers/source-context.js";

const path = "https://api.npmjs.org/downloads/point";
const check = { source: "npm-downloads", package: "aftercheck" };

describe("npm downloads source", () => {
  it("compares daily rates and totals using disjoint inclusive dates, without credentials", async () => {
    const fake = fixtureFetch([
      { url: `${path}/2026-12-04:2026-12-10/aftercheck`, fixture: "npm-downloads/after.json" },
      { url: `${path}/2026-11-27:2026-12-03/aftercheck`, fixture: "npm-downloads/baseline.json" },
    ]);
    const result = await npmDownloadsSource.execute(check, sourceContext(fake.fetch));
    expect(result.values).toEqual({ after: 20, baseline: 10, after_total: 140, baseline_total: 70 });
    expect(result.summary).toContain("today's UTC data is incomplete and excluded");
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests.every((request) => !request.headers.authorization)).toBe(true);
  });

  it("escapes scoped names, excludes the midday change day and divides by actual complete days", async () => {
    const pkg = "@example/pkg";
    const fake = fixtureFetch([
      { url: `${path}/2026-12-05:2026-12-10/%40example%2Fpkg`, body: { downloads: 60, start: "2026-12-05", end: "2026-12-10", package: pkg } },
      { url: `${path}/2026-12-01:2026-12-03/%40example%2Fpkg`, body: { downloads: 36, start: "2026-12-01", end: "2026-12-03", package: pkg } },
    ]);
    const context = sourceContext(fake.fetch);
    const anchor = new Date("2026-12-04T12:00Z");
    context.windows.anchor = anchor;
    context.windows.after = { from: anchor, to: context.now };
    context.windows.baseline = { from: new Date("2026-12-01T00:00Z"), to: anchor };
    expect((await npmDownloadsSource.execute({ ...check, package: pkg }, context)).values)
      .toEqual({ after: 10, baseline: 12, after_total: 60, baseline_total: 36 });
  });

  it("waits for a complete day rather than inventing zero downloads", async () => {
    const fake = fixtureFetch([]);
    const context = sourceContext(fake.fetch);
    context.now = new Date("2026-12-04T13:00Z");
    context.windows.after.to = context.now;
    context.windows.isComplete = false;
    expect(await npmDownloadsSource.execute(check, context)).toMatchObject({ status: "pending", values: {} });
    expect(fake.requests).toHaveLength(0);
    context.windows.isComplete = true;
    await expect(npmDownloadsSource.execute(check, context)).rejects.toThrow("at least one complete UTC day");
  });

  it("rejects a partial baseline and excessive windows without requests", async () => {
    const fake = fixtureFetch([]);
    const context = sourceContext(fake.fetch);
    context.windows.baseline.from = new Date("2026-12-03T23:00Z");
    await expect(npmDownloadsSource.execute(check, context)).rejects.toThrow("longer baseline");
    context.windows.baseline.from = new Date("2020-01-01T00:00Z");
    await expect(npmDownloadsSource.execute(check, context)).rejects.toThrow("540 complete days");
    expect(fake.requests).toHaveLength(0);
  });

  it.each([-1, 1.5, "12", null, Number.MAX_SAFE_INTEGER + 1])("rejects invalid download count %s", async (downloads) => {
    const fake = fixtureFetch([{ url: `${path}/2026-12-04:2026-12-10/aftercheck`,
      body: { downloads, start: "2026-12-04", end: "2026-12-10", package: "aftercheck" } }]);
    await expect(npmDownloadsSource.execute(check, sourceContext(fake.fetch))).rejects.toThrow("unexpected response");
  });

  it.each([
    { start: "2026-12-05", end: "2026-12-10", package: "aftercheck" },
    { start: "2026-12-04", end: "2026-12-09", package: "aftercheck" },
    { start: "2026-12-04", end: "2026-12-10", package: "other" },
  ])("rejects truncated or mismatched API responses", async (response) => {
    const fake = fixtureFetch([{ url: `${path}/2026-12-04:2026-12-10/aftercheck`, body: { downloads: 6, ...response } }]);
    await expect(npmDownloadsSource.execute(check, sourceContext(fake.fetch))).rejects.toThrow("does not cover");
  });

  it("propagates a registry error instead of reporting a passing zero", async () => {
    const fake = fixtureFetch([{ url: `${path}/2026-12-04:2026-12-10/aftercheck`, status: 404, body: { error: "not found" } }]);
    await expect(npmDownloadsSource.execute(check, sourceContext(fake.fetch))).rejects.toThrow("npm downloads answered 404");
  });

  it("validates a single package path and has a working example", () => {
    expect(npmDownloadsSource.schema.safeParse(npmDownloadsSource.example).success).toBe(true);
    for (const packageName of ["", "a,b", "../x", "@scope/", "https://x", "a?b", "@scope/a/b"]) {
      expect(npmDownloadsSource.schema.safeParse({ ...check, package: packageName }).success).toBe(false);
    }
  });
});
