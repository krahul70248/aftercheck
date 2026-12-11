import { describe, expect, it } from "vitest";
import { posthogSource, queryHost } from "../../src/sources/posthog.js";
import { fixtureFetch } from "../helpers/fixture-fetch.js";
import type { RecordedRequest } from "../helpers/fixture-fetch.js";
import { sourceContext } from "../helpers/source-context.js";

const KEY = "phx_fixture_personal_key_0123456789";
const QUERY_URL = "https://us.posthog.com/api/projects/4242/query/";
const ENV = { POSTHOG_API_KEY: KEY, POSTHOG_PROJECT_ID: "4242" };

function dateFrom(request: RecordedRequest): string {
  const body = request.body;
  if (typeof body !== "object" || body === null || !("query" in body)) return "";
  const query = body.query;
  if (typeof query !== "object" || query === null || !("dateRange" in query)) return "";
  const range = query.dateRange;
  return typeof range === "object" && range !== null && "date_from" in range ? String(range.date_from) : "";
}

const isAfter = (request: RecordedRequest): boolean => dateFrom(request).startsWith("2026-12-04");
const isBaseline = (request: RecordedRequest): boolean => dateFrom(request).startsWith("2026-11-27");

describe("posthog source", () => {
  it("compares funnel conversion after the change with the baseline", async () => {
    const fake = fixtureFetch([
      { method: "POST", url: QUERY_URL, when: isAfter, fixture: "posthog/funnel-after.json" },
      { method: "POST", url: QUERY_URL, when: isBaseline, fixture: "posthog/funnel-baseline.json" },
    ]);
    const result = await posthogSource.execute(
      { source: "posthog", funnel: ["app_opened", "listing_viewed"], conversion_window: "1d" },
      sourceContext(fake.fetch, ENV),
    );
    expect(result.values).toMatchObject({
      after: 0.45,
      after_entered: 1200,
      after_converted: 540,
      baseline_entered: 1100,
      baseline_converted: 506,
    });
    expect(result.values.baseline).toBeCloseTo(0.46);
    expect(result.values.change).toBeCloseTo(-0.01);
    expect(result.values.ratio).toBeCloseTo(0.978, 3);
    expect(result.summary).toBe("conversion 45.0% (540/1200) vs 46.0% (506/1100) before");

    const request = fake.requests[0];
    expect(request?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(request?.body).toEqual({
      name: "aftercheck 2026-12-04-photos-still-load",
      query: {
        kind: "FunnelsQuery",
        series: [
          { kind: "EventsNode", event: "app_opened" },
          { kind: "EventsNode", event: "listing_viewed" },
        ],
        dateRange: { date_from: "2026-12-04T00:00:00.000Z", date_to: "2026-12-11T00:00:00.000Z", explicitDate: true },
        funnelsFilter: { funnelVizType: "steps", funnelWindowInterval: 1, funnelWindowIntervalUnit: "day" },
      },
    });
  });

  it("adds up breakdown results", async () => {
    const fake = fixtureFetch([{ method: "POST", url: QUERY_URL, fixture: "posthog/funnel-breakdown.json" }]);
    const result = await posthogSource.execute({ source: "posthog", funnel: ["app_opened", "listing_viewed"] }, sourceContext(fake.fetch, ENV));
    expect(result.values).toMatchObject({ after: 0.45, after_entered: 1200, after_converted: 540 });
  });

  it("rejects truncated funnel steps instead of reporting 100% conversion", async () => {
    const fake = fixtureFetch([{ method: "POST", url: QUERY_URL, body: { results: [{ count: 100 }] } }]);
    await expect(posthogSource.execute({ source: "posthog", funnel: ["a", "b"] }, sourceContext(fake.fetch, ENV)))
      .rejects.toThrow(/incomplete funnel/i);
  });

  it("rejects a truncated breakdown group even when another group is complete", async () => {
    const fake = fixtureFetch([{ method: "POST", url: QUERY_URL,
      body: { results: [[{ count: 100 }, { count: 10 }], [{ count: 50 }]] } }]);
    await expect(posthogSource.execute({ source: "posthog", funnel: ["a", "b"] }, sourceContext(fake.fetch, ENV)))
      .rejects.toThrow(/incomplete funnel/i);
  });

  it("preserves empty funnel results as zero conversions", async () => {
    const fake = fixtureFetch([{ method: "POST", url: QUERY_URL, body: { results: [] } }]);
    const result = await posthogSource.execute({ source: "posthog", funnel: ["a", "b"] }, sourceContext(fake.fetch, ENV));
    expect(result.values).toMatchObject({ after: 0, after_entered: 0, after_converted: 0 });
  });

  it("compares a trend's daily average", async () => {
    const fake = fixtureFetch([
      { method: "POST", url: QUERY_URL, when: isAfter, fixture: "posthog/trend-after.json" },
      { method: "POST", url: QUERY_URL, when: isBaseline, fixture: "posthog/trend-baseline.json" },
    ]);
    const result = await posthogSource.execute({ source: "posthog", event: "listing_viewed" }, sourceContext(fake.fetch, ENV));
    expect(result.values).toMatchObject({ after: 300, baseline: 320, after_total: 2100, baseline_total: 2240, change: -20 });
    expect(result.summary).toBe("300.0 per day vs 320.0 before (2100 vs 2240 in total)");
    expect(fake.requests[0]?.body).toMatchObject({
      query: { kind: "TrendsQuery", series: [{ kind: "EventsNode", event: "listing_viewed", math: "total" }], interval: "day" },
    });
  });

  it("averages unique users per day for math: dau", async () => {
    const fake = fixtureFetch([{ method: "POST", url: QUERY_URL, fixture: "posthog/trend-after.json" }]);
    const result = await posthogSource.execute({ source: "posthog", event: "listing_viewed", math: "dau" }, sourceContext(fake.fetch, ENV));
    expect(result.values.after).toBe(300);
    expect(result.summary).toMatch(/users\/day/);
  });

  it("divides by the window's real length, not by PostHog's day buckets", async () => {
    // A 3-day window in a non-UTC project comes back as 4 buckets, two of them partial.
    const body = { results: [{ count: 1000, data: [100, 400, 400, 100], days: ["d1", "d2", "d3", "d4"] }] };
    const fake = fixtureFetch([{ method: "POST", url: QUERY_URL, body }]);
    const context = sourceContext(fake.fetch, ENV);
    context.windows.after = { from: new Date("2026-12-04T00:00:00Z"), to: new Date("2026-12-07T00:00:00Z") };
    const result = await posthogSource.execute({ source: "posthog", event: "listing_viewed", math: "dau" }, context);
    expect(result.values.after).toBeCloseTo(333.33, 2);
  });

  it("uses the app host, even when given the ingestion host", async () => {
    expect(queryHost(undefined)).toBe("https://us.posthog.com");
    expect(queryHost("https://us.i.posthog.com")).toBe("https://us.posthog.com");
    expect(queryHost("https://eu.i.posthog.com/")).toBe("https://eu.posthog.com");
    expect(queryHost("https://posthog.example.com")).toBe("https://posthog.example.com");
    const fake = fixtureFetch([{ method: "POST", url: "https://eu.posthog.com/api/projects/7/query/", fixture: "posthog/trend-after.json" }]);
    await posthogSource.execute(
      { source: "posthog", event: "x", project: 7 },
      sourceContext(fake.fetch, { POSTHOG_API_KEY: KEY, POSTHOG_HOST: "https://eu.i.posthog.com" }),
    );
    expect(fake.requests).toHaveLength(2);
  });

  it("explains key and project problems without printing the key", async () => {
    const fake = fixtureFetch([]);
    const check = { source: "posthog", event: "x" };
    await expect(posthogSource.execute(check, sourceContext(fake.fetch, {}))).rejects.toThrow("Set POSTHOG_API_KEY");
    const projectKey = "phc_project_key_0123456789";
    const error = await posthogSource
      .execute(check, sourceContext(fake.fetch, { POSTHOG_API_KEY: projectKey, POSTHOG_PROJECT_ID: "1" }))
      .catch((caught: unknown) => caught);
    expect(String(error)).toMatch(/looks like a project key/);
    expect(String(error)).not.toContain(projectKey);
    await expect(posthogSource.execute(check, sourceContext(fake.fetch, { POSTHOG_API_KEY: KEY }))).rejects.toThrow("POSTHOG_PROJECT_ID");
  });

  it("needs exactly one of funnel or event", () => {
    expect(posthogSource.schema.safeParse({ source: "posthog" }).success).toBe(false);
    expect(posthogSource.schema.safeParse({ source: "posthog", event: "a", funnel: ["a", "b"] }).success).toBe(false);
    expect(posthogSource.schema.safeParse({ source: "posthog", funnel: ["only-one"] }).success).toBe(false);
    expect(posthogSource.schema.safeParse(posthogSource.example).success).toBe(true);
    expect(posthogSource.label({ source: "posthog", funnel: ["a", "b"] })).toBe("PostHog funnel: a → b");
    expect(posthogSource.label({ source: "posthog", event: "a" })).toBe("PostHog trend: a (total)");
  });

  it("rejects an unexpected response shape", async () => {
    const fake = fixtureFetch([{ method: "POST", url: QUERY_URL, body: { error: "nope" } }]);
    await expect(posthogSource.execute({ source: "posthog", event: "x" }, sourceContext(fake.fetch, ENV))).rejects.toThrow(
      "unexpected shape",
    );
  });
});
