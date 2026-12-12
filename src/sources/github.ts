import { z } from "zod";
import { MS } from "../core/dates.js";
import { requestJson } from "../core/http.js";
import { defineSource, formatRate, metricFields, SourceError } from "./source.js";
import type { Link, SourceContext, TimeRange } from "./source.js";

export const githubSchema = z
  .strictObject({
    source: z.literal("github"),
    ...metricFields,
    repo: z
      .string()
      .regex(/^[\w.-]+\/[\w.-]+$/, { message: "Use owner/name" })
      .optional()
      .describe("owner/name. Default: the GITHUB_REPOSITORY variable (set in GitHub Actions)."),
    branch: z.string().min(1).optional().describe("Branch whose CI runs and commits count. Default: the repo's default branch."),
    workflow: z
      .string()
      .min(1)
      .optional()
      .describe("Only this workflow's runs, by file name (ci.yml) or ID. Default: all workflows."),
    labels: z
      .array(z.string().min(1))
      .optional()
      .describe("Only count new issues with all of these labels. Default: [bug] (GitHub's default bug label); [] counts every issue."),
  })
  .describe("CI failures, new issues and reverts on GitHub since the change, against the baseline. No key needed for public repos.");

export type GithubCheck = z.output<typeof githubSchema>;

const runsSchema = z.looseObject({
  total_count: z.number().int().nonnegative(),
  workflow_runs: z.array(
    z.looseObject({
      name: z.string().nullable().optional(),
      conclusion: z.string().nullable().optional(),
      html_url: z.string().optional(),
      created_at: z.string().optional(),
    }),
  ),
});
const searchSchema = z.looseObject({ total_count: z.number().int().nonnegative(), incomplete_results: z.boolean() });
const commitsSchema = z.array(
  z.looseObject({
    sha: z.string(),
    html_url: z.string().optional(),
    commit: z.looseObject({ message: z.string() }),
  }),
);
const repoSchema = z.looseObject({ default_branch: z.string() });

const MAX_PAGES = 5;
const MAX_COMMIT_PAGES = 3;
const MAX_DETAILS = 8;
const FAILED = new Set(["failure", "timed_out", "startup_failure"]);
const REVERT = /^Revert "|This reverts commit [0-9a-f]{7,40}/m;

interface GitHubApi {
  base: string;
  repo: string;
  headers: Record<string, string>;
  context: SourceContext;
}

async function get(api: GitHubApi, route: string, params: Record<string, string> = {}): Promise<unknown> {
  const url = new URL(`${api.base}${route}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const response = await requestJson(url.toString(), { headers: api.headers }, { service: "GitHub", fetch: api.context.fetch, secrets: api.context.secrets });
  return response.body;
}

function utc(date: Date): string {
  return `${date.toISOString().slice(0, 19)}+00:00`;
}

/** GitHub's range syntax, UTC with an explicit offset (search reads "Z" less reliably). */
function range(window: TimeRange): string {
  return `${utc(window.from)}..${utc(window.to)}`;
}

function days(window: TimeRange): number {
  return Math.max((window.to.getTime() - window.from.getTime()) / MS.day, 1 / 24);
}

interface CiNumbers {
  runs: number;
  failures: number;
  rate: number;
  failed: Link[];
}

async function ci(api: GitHubApi, check: GithubCheck, branch: string, window: TimeRange): Promise<CiNumbers> {
  const route = check.workflow
    ? `/repos/${api.repo}/actions/workflows/${encodeURIComponent(check.workflow)}/runs`
    : `/repos/${api.repo}/actions/runs`;
  let finished = 0;
  let failures = 0;
  const failed: Link[] = [];
  let seen = 0;
  let expected: number | undefined;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const body = runsSchema.parse(
      await get(api, route, { branch, status: "completed", created: range(window), per_page: "100", page: String(page) }),
    );
    if (body.total_count > MAX_PAGES * 100) throw new SourceError("GitHub returned too many CI runs; shorten the check window.");
    if (expected !== undefined && expected !== body.total_count) {
      throw new SourceError("GitHub returned inconsistent CI totals; retry the check.");
    }
    expected = body.total_count;
    seen += body.workflow_runs.length;
    if (seen > expected || (body.workflow_runs.length < 100 && seen < expected)) {
      throw new SourceError("GitHub returned incomplete CI data; retry the check.");
    }
    for (const run of body.workflow_runs) {
      if (run.conclusion === "success") finished += 1;
      if (run.conclusion && FAILED.has(run.conclusion)) {
        finished += 1;
        failures += 1;
        if (run.html_url) failed.push({ title: `CI failed: ${run.name ?? "workflow"} (${run.created_at?.slice(0, 10) ?? ""})`, url: run.html_url });
      }
    }
    if (seen === expected) break;
  }
  if (seen !== expected) throw new SourceError("GitHub returned incomplete CI data; shorten the check window.");
  return { runs: finished, failures, rate: finished > 0 ? failures / finished : 0, failed };
}

async function newIssues(api: GitHubApi, check: GithubCheck, window: TimeRange): Promise<number> {
  // Feature requests and good-first issues aren't problems; bug reports are.
  const labels = (check.labels ?? ["bug"]).map((label) => `label:"${label.replace(/"/g, "")}"`);
  const q = [`repo:${api.repo}`, "is:issue", `created:${range(window)}`, ...labels].join(" ");
  const result = searchSchema.parse(await get(api, "/search/issues", { q, per_page: "1" }));
  if (result.incomplete_results) throw new SourceError("GitHub returned an incomplete issue search; retry or shorten the check window.");
  return result.total_count;
}

async function reverts(api: GitHubApi, branch: string, window: TimeRange): Promise<Link[]> {
  const found: Link[] = [];
  // Probe one page past the bounded scan only if every earlier page was full.
  // A full third page can be exactly 300 commits or an incomplete sample.
  for (let page = 1; page <= MAX_COMMIT_PAGES + 1; page += 1) {
    const commits = commitsSchema.parse(
      await get(api, `/repos/${api.repo}/commits`, {
        sha: branch,
        since: window.from.toISOString(),
        until: window.to.toISOString(),
        per_page: "100",
        page: String(page),
      }),
    );
    if (page > MAX_COMMIT_PAGES && commits.length > 0) {
      throw new SourceError("GitHub returned too many commits; shorten the check window.");
    }
    for (const commit of commits) {
      if (REVERT.test(commit.commit.message)) {
        found.push({ title: `Revert: ${commit.commit.message.split("\n")[0] ?? commit.sha}`, url: commit.html_url ?? "" });
      }
    }
    if (commits.length < 100) break;
  }
  return found;
}

export const githubSource = defineSource({
  name: "github",
  kind: "metric",
  description:
    "CI failure rate, new issues and revert commits on GitHub after the change, compared with the baseline. Public repos need no key; in GitHub Actions it uses GITHUB_TOKEN.",
  schema: githubSchema,
  env: [
    { name: "GITHUB_TOKEN", description: "Token that can read the repo (optional for public repos)", secret: true, required: false },
    { name: "GITHUB_REPOSITORY", description: "owner/name (set by GitHub Actions)", secret: false, required: false },
    { name: "GITHUB_API_URL", description: "Default https://api.github.com (set by Actions; GHES too)", secret: false, required: false },
  ],
  defaultPass:
    "reverts == 0 and ci_failure_rate <= baseline_ci_failure_rate + 0.1 and new_issues_per_day <= max(baseline_new_issues_per_day * 1.5, 1)",
  values: {
    ci_runs: "Finished CI runs on the branch in the window (successes and failures)",
    ci_failures: "Failed or timed-out CI runs in the window",
    ci_failure_rate: "ci_failures ÷ ci_runs (0 when there were no runs)",
    baseline_ci_failure_rate: "The same rate in the baseline window",
    new_issues: "Issues opened in the window with the labels: (default: bug)",
    new_issues_per_day: "new_issues ÷ the days the window has run",
    baseline_new_issues_per_day: "The same rate in the baseline window",
    reverts: "Revert commits on the branch in the window",
  },
  example: { source: "github", window: "7d" },
  label: (config) => config.name ?? "GitHub: CI, new issues, reverts",
  run: async (config, context) => {
    const repo = config.repo ?? context.env.GITHUB_REPOSITORY;
    if (!repo) throw new SourceError("Set repo: owner/name in the check, or the GITHUB_REPOSITORY variable.");
    const token = context.env.GITHUB_TOKEN;
    const api: GitHubApi = {
      base: (context.env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, ""),
      repo,
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "aftercheck",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      context,
    };
    const branch = config.branch ?? repoSchema.parse(await get(api, `/repos/${repo}`)).default_branch;
    const { after, baseline } = context.windows;
    const ciAfter = await ci(api, config, branch, after);
    const ciBefore = await ci(api, config, branch, baseline);
    const issuesAfter = await newIssues(api, config, after);
    const issuesBefore = await newIssues(api, config, baseline);
    const reverted = await reverts(api, branch, after);

    const issuesPerDay = issuesAfter / days(after);
    const baselineIssuesPerDay = issuesBefore / days(baseline);
    const links = [...reverted, ...ciAfter.failed].slice(0, MAX_DETAILS);
    return {
      values: {
        ci_runs: ciAfter.runs,
        ci_failures: ciAfter.failures,
        ci_failure_rate: ciAfter.rate,
        baseline_ci_failure_rate: ciBefore.rate,
        new_issues: issuesAfter,
        new_issues_per_day: issuesPerDay,
        baseline_new_issues_per_day: baselineIssuesPerDay,
        reverts: reverted.length,
      },
      summary: [
        `CI ${ciAfter.failures} of ${ciAfter.runs} runs failed (${formatRate(ciAfter.rate)} vs ${formatRate(ciBefore.rate)} before)`,
        `${issuesAfter} new issues (${issuesPerDay.toFixed(1)}/day vs ${baselineIssuesPerDay.toFixed(1)}/day before)`,
        `${reverted.length} reverts on ${branch}`,
      ].join("; "),
      details: links.map((link) => link.title),
      links,
    };
  },
});
