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

  it("rejects incomplete CI counts beyond the page budget", async () => {
    const fake = fixtureFetch([
      { url: `${API}/repos/example/app/actions/runs`, when: (r) => query(r, "created") === AFTER,
        body: { total_count: 501, workflow_runs: Array.from({ length: 100 }, () => ({ conclusion: "success" })) } },
      ...routes(),
    ]);
    await expect(githubSource.execute({ source: "github" }, sourceContext(fake.fetch, ENV)))
      .rejects.toThrow(/CI.*incomplete/i);
  });

  it("rejects an incomplete issue search rather than counting a partial result", async () => {
    const fake = fixtureFetch([
      { url: `${API}/search/issues`, body: { total_count: 0, incomplete_results: true } },
      ...routes(),
    ]);
    await expect(githubSource.execute({ source: "github" }, sourceContext(fake.fetch, ENV)))
      .rejects.toThrow(/issue search.*incomplete/i);
  });

  it("rejects incomplete commit history when an additional page exists", async () => {
    const commit = { sha: "a", commit: { message: "Normal commit" } };
    const fake = fixtureFetch([
      { url: `${API}/repos/example/app/commits`, when: (r) => Number(query(r, "page")) <= 3,
        body: Array.from({ length: 100 }, () => commit) },
      { url: `${API}/repos/example/app/commits`, body: [{ ...commit, commit: { message: 'Revert "change"' } }] },
      ...routes(),
    ]);
    await expect(githubSource.execute({ source: "github" }, sourceContext(fake.fetch, ENV)))
      .rejects.toThrow(/commit history.*incomplete/i);
  });

  it("accepts exactly 300 commits when a final probe is empty", async () => {
    const fake = fixtureFetch([
      { url: `${API}/repos/example/app/commits`, when: (r) => Number(query(r, "page")) <= 3,
        body: Array.from({ length: 100 }, () => ({ sha: "a", commit: { message: "Normal commit" } })) },
      { url: `${API}/repos/example/app/commits`, body: [] },
      ...routes(),
    ]);
    const result = await githubSource.execute({ source: "github" }, sourceContext(fake.fetch, ENV));
    expect(result.values.reverts).toBe(0);
    expect(fake.requests.filter((r) => r.url.pathname.endsWith("/commits"))).toHaveLength(4);
  });

  it("needs a repo", async () => {
    await expect(githubSource.execute({ source: "github" }, sourceContext(fixtureFetch([]).fetch, {}))).rejects.toThrow(
      "Set repo: owner/name in the check, or the GITHUB_REPOSITORY variable.",
    );
    expect(githubSource.schema.safeParse({ source: "github", repo: "not a repo" }).success).toBe(false);
    expect(githubSource.schema.safeParse(githubSource.example).success).toBe(true);
  });
});
