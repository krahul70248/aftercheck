import { describe, expect, it } from "vitest";
import { evaluatePass } from "../../src/core/expression.js";
import { githubSource } from "../../src/sources/github.js";
import { fixtureFetch } from "../helpers/fixture-fetch.js";
import type { FixtureRoute, RecordedRequest } from "../helpers/fixture-fetch.js";
import { sourceContext } from "../helpers/source-context.js";

const API = "https://api.github.com";
const AFTER = "2026-12-04T00:00:00+00:00..2026-12-11T00:00:00+00:00";
const BASELINE = "2026-11-27T00:00:00+00:00..2026-12-04T00:00:00+00:00";
const ENV = { GITHUB_REPOSITORY: "example/app" };

const query = (request: RecordedRequest, key: string): string => request.url.searchParams.get(key) ?? "";

function routes(overrides: { commits?: string } = {}): FixtureRoute[] {
  return [
    { url: `${API}/repos/example/app`, fixture: "github/repo.json" },
    { url: `${API}/repos/example/app/actions/runs`, when: (r) => query(r, "created") === AFTER, fixture: "github/runs-after.json" },
    { url: `${API}/repos/example/app/actions/runs`, when: (r) => query(r, "created") === BASELINE, fixture: "github/runs-baseline.json" },
    { url: `${API}/search/issues`, when: (r) => query(r, "q").includes(AFTER), fixture: "github/search-after.json" },
    { url: `${API}/search/issues`, when: (r) => query(r, "q").includes(BASELINE), fixture: "github/search-baseline.json" },
    { url: `${API}/repos/example/app/commits`, fixture: overrides.commits ?? "github/commits-after.json" },
  ];
}

describe("github source", () => {
  it("counts CI failures, new issues and reverts against the baseline", async () => {
    const fake = fixtureFetch(routes());
    const result = await githubSource.execute({ source: "github" }, sourceContext(fake.fetch, ENV));
    expect(result.values).toEqual({
      ci_runs: 3, // the cancelled run doesn't count
      ci_failures: 1,
      ci_failure_rate: 1 / 3,
      baseline_ci_failure_rate: 0,
      new_issues: 3,
      new_issues_per_day: 3 / 7,
      baseline_new_issues_per_day: 2 / 7,
      reverts: 1,
    });
    expect(result.summary).toBe(
      "CI 1 of 3 runs failed (33.3% vs 0.0% before); 3 new issues (0.4/day vs 0.3/day before); 1 reverts on main",
    );
    expect(result.links?.map((link) => link.url)).toEqual([
      `https://github.com/example/app/commit/${"a".repeat(40)}`,
      "https://github.com/example/app/actions/runs/9000000002",
    ]);
  });

  it("counts bug reports by default, and every issue with labels: []", async () => {
    const fake = fixtureFetch(routes());
    await githubSource.execute({ source: "github" }, sourceContext(fake.fetch, ENV));
    expect(fake.requests.find((r) => r.url.pathname === "/search/issues")?.url.searchParams.get("q")).toBe(
      `repo:example/app is:issue created:${AFTER} label:"bug"`,
    );
    const all = fixtureFetch(routes());
    await githubSource.execute({ source: "github", labels: [] }, sourceContext(all.fetch, ENV));
    expect(all.requests.find((r) => r.url.pathname === "/search/issues")?.url.searchParams.get("q")).toBe(
      `repo:example/app is:issue created:${AFTER}`,
    );
  });

  it("asks GitHub for the right branch, window and filters, without a token for public repos", async () => {
    const fake = fixtureFetch(routes());
    await githubSource.execute({ source: "github", labels: ["bug", 'p"1'] }, sourceContext(fake.fetch, ENV));
    const runs = fake.requests.find((r) => r.url.pathname.endsWith("/actions/runs"));
    expect(Object.fromEntries(runs?.url.searchParams ?? [])).toMatchObject({ branch: "main", status: "completed", created: AFTER });
    const search = fake.requests.find((r) => r.url.pathname === "/search/issues");
    expect(search?.url.searchParams.get("q")).toBe(`repo:example/app is:issue created:${AFTER} label:"bug" label:"p1"`);
    const commits = fake.requests.find((r) => r.url.pathname.endsWith("/commits"));
    expect(Object.fromEntries(commits?.url.searchParams ?? [])).toMatchObject({
      sha: "main",
      since: "2026-12-04T00:00:00.000Z",
      until: "2026-12-11T00:00:00.000Z",
    });
    expect(fake.requests.every((r) => r.headers.authorization === undefined)).toBe(true);
  });

  it("uses a token, a branch and one workflow when given", async () => {
    const token = "ghs_fixture_token_0123456789abcdef";
    const fake = fixtureFetch([
      { url: `${API}/repos/example/app/actions/workflows/ci.yml/runs`, fixture: "github/runs-after.json" },
      { url: `${API}/search/issues`, fixture: "github/search-after.json" },
      { url: `${API}/repos/example/app/commits`, fixture: "github/commits-after.json" },
    ]);
    await githubSource.execute(
      { source: "github", branch: "release", workflow: "ci.yml" },
      sourceContext(fake.fetch, { ...ENV, GITHUB_TOKEN: token }),
    );
    expect(fake.requests.some((r) => r.url.pathname === "/repos/example/app")).toBe(false); // branch given: no lookup
    expect(fake.requests.every((r) => r.headers.authorization === `Bearer ${token}`)).toBe(true);
    expect(fake.requests[0]?.url.searchParams.get("branch")).toBe("release");
  });

  it("by default passes only with no reverts, steady CI and no burst of new issues", async () => {
    const rule = githubSource.defaultPass ?? "";
    const result = await githubSource.execute({ source: "github" }, sourceContext(fixtureFetch(routes()).fetch, ENV));
    expect(evaluatePass(rule, result.values)).toBe(false); // a revert, and CI failing more often
    const calm = { ...result.values, reverts: 0, ci_failure_rate: 0.05 };
    expect(evaluatePass(rule, calm)).toBe(true);
    expect(evaluatePass(rule, { ...calm, new_issues_per_day: 2 })).toBe(false);
  });

  it("needs a repo", async () => {
    await expect(githubSource.execute({ source: "github" }, sourceContext(fixtureFetch([]).fetch, {}))).rejects.toThrow(
      "Set repo: owner/name in the check, or the GITHUB_REPOSITORY variable.",
    );
    expect(githubSource.schema.safeParse({ source: "github", repo: "not a repo" }).success).toBe(false);
    expect(githubSource.schema.safeParse(githubSource.example).success).toBe(true);
  });
});

const fullCommits = (page: number): { sha: string; commit: { message: string } }[] =>
  Array.from({ length: 100 }, (_, i) => ({ sha: (page * 100 + i).toString(16).padStart(40, "0"), commit: { message: "normal change" } }));
const execute = (fake: ReturnType<typeof fixtureFetch>): ReturnType<typeof githubSource.execute> =>
  githubSource.execute({ source: "github" }, sourceContext(fake.fetch, ENV));

describe("github completeness checks", () => {
  const runPath = `${API}/repos/example/app/actions/runs`;
  const commitPath = `${API}/repos/example/app/commits`;
  const issuePath = `${API}/search/issues`;
  const fullRuns = Array.from({ length: 100 }, () => ({ conclusion: "success" }));


  it("does not report a CI result from a window larger than the page budget", async () => {
    const fake = fixtureFetch([
      { url: runPath, when: (r) => query(r, "created") === AFTER, body: { total_count: 501, workflow_runs: fullRuns } },
      ...routes(),
    ]);
    await expect(execute(fake)).rejects.toThrow("too many CI runs");
  });

  it("rejects an unexpectedly incomplete CI page rather than counting it as complete", async () => {
    const fake = fixtureFetch([
      { url: runPath, when: (r) => query(r, "created") === AFTER && query(r, "page") === "1", body: { total_count: 101, workflow_runs: fullRuns } },
      { url: runPath, when: (r) => query(r, "created") === AFTER && query(r, "page") === "2", body: { total_count: 101, workflow_runs: [] } },
      ...routes(),
    ]);
    await expect(execute(fake)).rejects.toThrow("incomplete CI");
  });

  it("accepts the exact CI page limit when every run is present", async () => {
    const fake = fixtureFetch([
      { url: runPath, when: (r) => query(r, "created") === AFTER, body: { total_count: 500, workflow_runs: fullRuns } },
      ...routes(),
    ]);
    expect((await execute(fake)).values.ci_runs).toBe(500);
  });

  it("does not turn an incomplete issue search into a low bug count", async () => {
    const fake = fixtureFetch([
      { url: issuePath, when: (r) => query(r, "q").includes(AFTER), body: { total_count: 0, incomplete_results: true } },
      ...routes(),
    ]);
    await expect(execute(fake)).rejects.toThrow("incomplete issue search");
  });

  it("checks whether a full commit page actually ended the result", async () => {
    const pages = [1, 2, 3].map((page) => ({
      url: commitPath, when: (r: RecordedRequest) => query(r, "page") === String(page), body: fullCommits(page),
    }));
    const overflow = fixtureFetch([
      ...pages,
      { url: commitPath, when: (r) => query(r, "page") === "4", body: [{ sha: "z", commit: { message: 'Revert "feature"' } }] },
      ...routes(),
    ]);
    await expect(execute(overflow)).rejects.toThrow("too many commits");
    const exact = fixtureFetch([
      ...pages, { url: commitPath, when: (r) => query(r, "page") === "4", body: [] }, ...routes(),
    ]);
    expect((await execute(exact)).values.reverts).toBe(0);
    expect(exact.requests.filter((request) => request.url.pathname.endsWith("/commits"))).toHaveLength(4);
  });
});
